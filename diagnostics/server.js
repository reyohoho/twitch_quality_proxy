'use strict';
const http = require('node:http');
const { isIP } = require('node:net');
const { validate } = require('./validation');
const { Spool, digest } = require('./spool');
const { createStore } = require('./mysql');
const fail = (status, message) => Object.assign(new Error(message), { status });
const LIMIT = 64 * 1024;
const STORAGE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ENOSPC', 'EIO', 'EACCES',
  'PROTOCOL_SEQUENCE_TIMEOUT', 'PROTOCOL_CONNECTION_LOST', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT',
  'ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS',
  'ER_SERVER_SHUTDOWN', 'ER_OPTION_PREVENTS_STATEMENT', 'ER_NET_PACKET_TOO_LARGE', 'ER_NO_SUCH_TABLE'
]);
function storageErrorCode(error) {
  if (error?.message === 'No connections available.') return 'POOL_EXHAUSTED';
  if (error?.message === 'Queue limit reached.') return 'POOL_QUEUE_LIMIT';
  return STORAGE_CODES.has(error?.code) ? error.code : 'UNKNOWN';
}

function configFromEnv(env = process.env) {
  const config = { spoolDir: env.SPOOL_DIR || '/data/spool', maxSpoolReports: 10000, maxSpoolBytes: 256 * 1024 * 1024,
    retentionDays: 3, ratePerMinute: 30, maxIps: 10000, maxConcurrent: 32, tickMs: 5000, bodyTimeoutMs: 5000,
    trustedProxies: (env.TRUST_PROXY_IPS || '').split(',').map(s => s.trim()).filter(Boolean) };
  for (const [name, key] of Object.entries({ MAX_SPOOL_REPORTS: 'maxSpoolReports', MAX_SPOOL_BYTES: 'maxSpoolBytes', RETENTION_DAYS: 'retentionDays', RATE_PER_MINUTE: 'ratePerMinute', MAX_CONCURRENT: 'maxConcurrent' })) {
    if (env[name] !== undefined) config[key] = Number(env[name]);
  }
  return config;
}

function readBody(req, timeoutMs) {
  return new Promise((resolve, reject) => {
    let bytes = 0, settled = false;
    const chunks = [];
    const timer = setTimeout(() => finish(fail(408, 'Body timeout')), timeoutMs);
    function finish(error) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      req.removeListener('data', data); req.removeListener('end', end);
      if (error) { req.pause(); reject(error); }
      else {
        try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
        catch (_) { reject(fail(400, 'Invalid UTF-8 JSON')); }
      }
    }
    function data(chunk) { bytes += chunk.length; if (bytes > LIMIT) finish(fail(413, 'Body too large')); else chunks.push(chunk); }
    function end() { finish(); }
    req.on('data', data).on('end', end).on('error', () => finish(fail(400, 'Body error'))).on('aborted', () => finish(fail(400, 'Body aborted')));
  });
}

function createService(options = {}) {
  const config = { ...configFromEnv({}), ...options };
  for (const key of ['maxSpoolReports', 'maxSpoolBytes', 'retentionDays', 'ratePerMinute', 'maxIps', 'maxConcurrent', 'tickMs', 'bodyTimeoutMs']) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`Invalid ${key}`);
  }
  if (config.trustedProxies.some(ip => !isIP(ip))) throw new Error('Invalid TRUST_PROXY_IPS');
  const store = config.store || createStore();
  const spool = new Spool(config);
  const ips = new Map();
  let active = 0, ready = false, closing = false, task = null, lastCleanup = 0, nextAttempt = 0, failures = 0;
  let healthAt = 0, spoolHealthy = false;
  const ids = new Map();
  function rateAllowed(req) {
    let ip = req.socket.remoteAddress;
    if (config.trustedProxies.includes(ip)) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded !== 'string' || !isIP(forwarded)) return false;
      ip = forwarded;
    }
    const now = Date.now();
    let state = ips.get(ip);
    if (!state || now >= state.until) {
      if (ips.size >= config.maxIps) {
        for (const [key, item] of ips) if (now >= item.until) ips.delete(key);
        if (!ips.has(ip) && ips.size >= config.maxIps) return false;
      }
      state = { until: now + 60000, count: 0 }; ips.set(ip, state);
    }
    return ++state.count <= config.ratePerMinute;
  }
  async function sameId(id, action) {
    const previous = ids.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(action);
    ids.set(id, current);
    try { return await current; } finally { if (ids.get(id) === current) ids.delete(id); }
  }
  async function persist(report, payload) {
    const record = { payload, hash: digest(payload), receivedAt: Date.now() };
    return sameId(report.id, async () => {
      if (spool.existing(report.id, record.hash)) return;
      if (ready && Date.now() >= nextAttempt) {
        try { await store.insert(record); return; }
        catch (error) {
          if (error.status === 409) throw error;
          if (ready) console.error('Diagnostics storage failure:', 'write', storageErrorCode(error));
          ready = false; nextAttempt = Date.now() + 5000;
        }
      }
      spool.put(record); // ACK only after file + directory fsync.
    });
  }
  async function tick() {
    if (closing || task || Date.now() < nextAttempt) return;
    task = (async () => {
      try {
        if (!ready) await store.initialize();
        await store.ping(); ready = true;
        for (let batch = 0; batch < 4; batch++) {
          const pending = spool.pending(32);
          if (!pending.length) break;
          for (const item of pending) {
            await sameId(item.id, async () => {
              // Retain recovered reports for a full window after reaching shared storage.
              try { await store.insert({ ...item.record, receivedAt: Date.now() }); spool.remove(item.id); }
              catch (error) { if (error.status === 409) spool.quarantine(item.id); else throw error; }
            });
          }
        }
        if (Date.now() - lastCleanup > 60000) {
          await store.cleanup(Date.now() - config.retentionDays * 86400000);
          lastCleanup = Date.now();
          for (const [ip, state] of ips) if (Date.now() >= state.until) ips.delete(ip);
        }
        failures = 0; nextAttempt = 0;
      } catch (error) {
        console.error('Diagnostics storage failure:', 'maintenance', storageErrorCode(error));
        ready = false;
        nextAttempt = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(failures++, 6));
      }
    })();
    try { await task; } finally { task = null; }
  }
  const server = http.createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    req.on('error', () => {});
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    function reply(status, value) {
      if (res.destroyed) return;
      if (!req.complete) { res.setHeader('Connection', 'close'); res.once('finish', () => req.destroy()); }
      res.writeHead(status, { 'Content-Type': 'application/json;charset=UTF-8' });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    }
    let admitted = false;
    try {
      const url = new URL(req.url, 'http://localhost');
      if (closing || active >= config.maxConcurrent) throw fail(503, 'Server busy');
      active++; admitted = true;
      if (req.method === 'GET' && url.pathname === '/healthz') {
        // Public health probes must not turn every GET into synchronous disk writes.
        if (Date.now() - healthAt >= 5000) {
          try { spool.check(); spoolHealthy = true; } catch (_) { spoolHealthy = false; }
          healthAt = Date.now();
        }
        if (!spoolHealthy) throw fail(503, 'Spool unavailable');
        return reply(200, { ready: true, database: ready, spool: spool.status() });
      }
      if (url.pathname !== '/api/diagnostics/reports') throw fail(404, 'Not found');
      if (req.method === 'OPTIONS') return reply(204);
      if (req.method !== 'POST') throw fail(405, 'Method not allowed');
      if (!rateAllowed(req)) { res.setHeader('Retry-After', '60'); throw fail(429, 'Rate limit exceeded'); }
      if (!['text/plain', 'application/json'].includes((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()) || req.headers['content-encoding']) throw fail(415, 'Use uncompressed JSON or text/plain');
      if (Number(req.headers['content-length']) > LIMIT) throw fail(413, 'Body too large');
      const report = await readBody(req, config.bodyTimeoutMs);
      const payload = validate(report);
      if (Buffer.byteLength(payload) > LIMIT) throw fail(413, 'Canonical body too large');
      await persist(report, payload);
      reply(200, { accepted: true, id: report.id });
    } catch (error) {
      // No bodies, headers, credentials or database errors in public logs/responses.
      reply(error.status || 503, { error: error.status ? error.message : 'Storage unavailable' });
    } finally {
      if (admitted) active--;
    }
  });
  server.headersTimeout = 10000; server.requestTimeout = 15000; server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 40; server.maxConnections = config.maxConcurrent * 2;
  server.on('clientError', (_error, socket) => socket.destroy());
  const timer = setInterval(() => { tick().catch(() => {}); }, config.tickMs); timer.unref();
  return {
    server, spool, tick,
    listen(port = 8787, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.removeListener('error', reject); tick().catch(() => {}); resolve(server.address()); });
      });
    },
    async close() {
      closing = true; clearInterval(timer);
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      if (task) await task;
      spool.close(); await store.close();
    }
  };
}
if (require.main === module) {
  try {
    const service = createService(configFromEnv());
    service.listen().catch(() => { console.error('Diagnostics listener failed'); process.exitCode = 1; });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => service.close().then(() => process.exit(0)));
  } catch (_) { console.error('Diagnostics startup failed: check database configuration and spool volume'); process.exitCode = 1; }
}
module.exports = { createService, configFromEnv };
