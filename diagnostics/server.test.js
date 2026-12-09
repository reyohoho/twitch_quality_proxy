'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');
const { createService } = require('./server');
const { createStore } = require('./mysql');
const { digest } = require('./spool');
const route = '/api/diagnostics/reports';
function report(extra = {}) {
  return { schema: 1, id: randomUUID(), installationId: randomUUID(), sessionId: randomUUID(), createdAt: Date.now(),
    version: 'test', platform: 'chromium', reason: 'error', context: {},
    events: [{ at: Date.now(), source: 'main', type: 'network.error', data: { status: 503 } }], ...extra };
}
function memoryStore() {
  const rows = new Map();
  return { rows, online: true,
    async initialize() { if (!this.online) throw Error('offline'); },
    async ping() { if (!this.online) throw Error('offline'); },
    async insert(record) {
      if (!this.online) throw Error('offline');
      const id = JSON.parse(record.payload).id;
      if (rows.has(id) && rows.get(id).hash !== record.hash) throw Object.assign(Error('conflict'), { status: 409 });
      rows.set(id, record);
    },
    async cleanup(cutoff) { for (const [id, row] of rows) if (row.receivedAt < cutoff) rows.delete(id); },
    async close() {}
  };
}
async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rte-diagnostics-'));
  const nodes = new Set();
  t.after(async () => { for (const node of nodes) await node.close(); rmSync(dir, { recursive: true, force: true }); });
  async function start(extra = {}) {
    const service = createService({ spoolDir: join(dir, 'spool'), store: options.store || memoryStore(), tickMs: 20, ...options, ...extra });
    nodes.add(service);
    const address = await service.listen(0, '127.0.0.1');
    return { service, url: `http://127.0.0.1:${address.port}`, async stop() { await service.close(); nodes.delete(service); } };
  }
  return { start };
}
const post = (url, value, headers = {}) => fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...headers }, body: typeof value === 'string' ? value : JSON.stringify(value) });
async function until(check) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await wait(25); }
  assert.fail('Local collector did not converge');
}

test('CORS acknowledgment, validation, no public reads or credentials, byte limit', async t => {
  const { url } = await (await fixture(t, { ratePerMinute: 1000 })).start();
  const value = report();
  const response = await post(url, value);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: true, id: value.id });
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.equal((await fetch(url + route)).status, 405);
  assert.equal((await fetch(url + route, { method: 'OPTIONS' })).status, 204);
  for (const value of [null, {}, report({ id: 'invalid' }), report({ createdAt: -1 }), report({ events: Array(129).fill({}) }), report({ context: { long: 'x'.repeat(4097) } })]) {
    assert.equal((await post(url, value)).status, 400);
  }
  assert.equal((await post(url, '{')).status, 400);
  assert.equal((await post(url, 'я'.repeat(33000))).status, 413);
  assert.equal((await post(url, report(), { 'Content-Type': 'application/xml' })).status, 415);
});

test('durable offline ACK survives collector restart and drains into shared storage', async t => {
  const store = memoryStore(); store.online = false;
  const f = await fixture(t, { store });
  let a = await f.start();
  const value = report();
  assert.equal((await post(a.url, value)).status, 200);
  assert.equal(a.service.spool.status().reports, 1);
  assert.equal((await post(a.url, { ...value, version: 'conflict' })).status, 409);
  await a.stop();
  store.online = true;
  a = await f.start();
  await until(() => store.rows.has(value.id) && a.service.spool.status().reports === 0);
  assert.equal((await post(a.url, value)).status, 200);
  assert.equal(store.rows.size, 1);
  assert.equal((await post(a.url, { ...value, version: 'conflict' })).status, 409);
});

test('recovered reports survive retention after a long database outage', async t => {
  const store = memoryStore(); store.online = false;
  const { url, service } = await (await fixture(t, { store })).start();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const value = report();
  assert.equal((await post(url, value)).status, 200);
  now += 4 * 86400000;
  store.online = true;
  await service.tick();
  assert.equal(service.spool.status().reports, 0);
  assert(store.rows.has(value.id), 'recovery must not immediately expire acknowledged data');
  assert.equal(store.rows.get(value.id).receivedAt, now, 'retention starts when the report reaches shared storage');
});

test('disconnected clients keep their concurrency slot until persistence finishes', async t => {
  const store = memoryStore();
  const { url, service } = await (await fixture(t, { store, maxConcurrent: 1 })).start();
  await until(async () => (await (await fetch(url + '/healthz')).json()).database);
  let release, writes = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const insert = store.insert.bind(store);
  store.insert = async record => { writes++; await blocked; await insert(record); writes--; };
  const closed = new Promise(resolve => service.server.once('request', (_req, res) => res.once('close', resolve)));
  const controller = new AbortController();
  const pending = fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(report()), signal: controller.signal }).catch(() => {});
  try {
    await until(() => writes === 1);
    controller.abort(); await pending; await closed;
    const response = await fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(report()), signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 503, 'an aborted response cannot admit another storage operation');
    assert.equal(writes, 1);
  } finally { release(); }
  await until(() => writes === 0);
  assert.equal((await post(url, report())).status, 200, 'the slot is released when storage work finishes');
});

test('full durable queue rejects new reports rather than silently dropping acknowledged writes', async t => {
  const store = memoryStore(); store.online = false;
  const { url } = await (await fixture(t, { store, maxSpoolReports: 1 })).start();
  const value = report();
  assert.equal((await post(url, value)).status, 200);
  assert.equal((await post(url, value)).status, 200);
  assert.equal((await post(url, report())).status, 503);
  assert.equal((await fetch(url + '/healthz')).status, 503, 'full spool must not appear healthy');
});

test('health checks cache disk probes and distinguish unavailable spool from offline MySQL', async t => {
  const store = memoryStore(); store.online = false;
  const { url, service } = await (await fixture(t, { store })).start();
  let now = Date.now(), probes = 0, writable = true;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(service.spool, 'check', () => { probes++; if (!writable) throw Error('disk unavailable'); });
  const health = await fetch(url + '/healthz');
  assert.equal(health.status, 200, 'offline database can be buffered durably');
  assert.equal((await health.json()).database, false);
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal(probes, 1, 'monitoring cannot force a disk write on every request');
  writable = false; now += 5001;
  assert.equal((await fetch(url + '/healthz')).status, 503);
  assert.equal((await fetch(url + '/healthz')).status, 503);
  assert.equal(probes, 2, 'failed probes are cached too');
  writable = true; now += 5001;
  assert.equal((await fetch(url + '/healthz')).status, 200);
});

test('per-IP bounds ignore untrusted forwarded headers and support an explicit reverse proxy', async t => {
  const { url } = await (await fixture(t, { ratePerMinute: 1 })).start();
  assert.equal((await post(url, report(), { 'X-Forwarded-For': '192.0.2.1' })).status, 200);
  const limited = await post(url, report(), { 'X-Forwarded-For': '192.0.2.2' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('access-control-allow-origin'), '*');
  const second = await (await fixture(t, { ratePerMinute: 1, trustedProxies: ['127.0.0.1'] })).start();
  assert.equal((await post(second.url, report(), { 'X-Forwarded-For': '192.0.2.1' })).status, 200);
  assert.equal((await post(second.url, report(), { 'X-Forwarded-For': '192.0.2.2' })).status, 200);
});

test('maintenance drains multiple small batches but keeps each pass bounded', async t => {
  const store = memoryStore();
  const { url, service } = await (await fixture(t, { store, tickMs: 60000 })).start();
  await until(async () => (await (await fetch(url + '/healthz')).json()).database);
  for (let i = 0; i < 130; i++) {
    const payload = JSON.stringify(report());
    service.spool.put({ payload, hash: digest(payload), receivedAt: Date.now() });
  }
  const pending = service.spool.pending.bind(service.spool);
  t.mock.method(service.spool, 'pending', limit => {
    assert.equal(limit, 32, 'do not load a large backlog into memory at once');
    return pending(limit);
  });
  await service.tick();
  assert.equal(store.rows.size, 128);
  assert.equal(service.spool.status().reports, 2, 'a maintenance pass must yield after four batches');
  await service.tick();
  assert.equal(store.rows.size, 130);
  assert.equal(service.spool.status().reports, 0);
});

test('storage logs use fixed codes and a failed drain retains all unwritten reports', async t => {
  const messages = [];
  t.mock.method(console, 'error', (...args) => messages.push(args.join(' ')));
  const store = memoryStore();
  const { url, service } = await (await fixture(t, { store, tickMs: 60000 })).start();
  await until(async () => (await (await fetch(url + '/healthz')).json()).database);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const insert = store.insert.bind(store);
  const privateError = Object.assign(Error('password=private-fixture; SQL payload=private-report'), { code: 'private-fixture' });
  store.insert = async () => { throw privateError; };
  const value = report();
  assert.equal((await post(url, value)).status, 200, 'failed database write is durably acknowledged');
  assert.equal(service.spool.status().reports, 1);
  const extra = JSON.stringify(report());
  service.spool.put({ payload: extra, hash: digest(extra), receivedAt: now });
  now += 5001;
  let writes = 0;
  store.insert = async record => {
    if (++writes === 2) throw Object.assign(privateError, { code: 'ECONNRESET' });
    await insert(record);
  };
  await service.tick();
  assert.equal(store.rows.size, 1);
  assert.equal(service.spool.status().reports, 1, 'only committed reports leave the spool');
  assert.equal((await (await fetch(url + '/healthz')).json()).database, false);
  assert.deepEqual(messages, [
    'Diagnostics storage failure: write UNKNOWN',
    'Diagnostics storage failure: maintenance ECONNRESET'
  ]);
  store.insert = insert;
  now += 5001;
  await service.tick();
  assert.equal(store.rows.size, 2);
  assert.equal(service.spool.status().reports, 0);
});

test('shared MySQL integration: two collectors deduplicate, UTF-8 round-trip and bounded retention', { skip: !process.env.TEST_MYSQL_PORT }, async t => {
  const env = { DB_HOST: '127.0.0.1', DB_PORT: process.env.TEST_MYSQL_PORT, DB_USER: 'root', DB_PASSWORD: 'local-diagnostics-test', DB_NAME: 'rte_diagnostics_test' };
  const store = createStore(env);
  const { url, service } = await (await fixture(t, { store, ratePerMinute: 1000 })).start();
  await until(async () => (await (await fetch(url + '/healthz')).json()).database);
  await Promise.all(Array.from({ length: 32 }, () => store.ping()));
  assert.equal((await (await fetch(url + '/healthz')).json()).database, true, 'an admitted burst must wait for the four database connections');
  const burst = Array.from({ length: 32 }, () => report());
  const responses = await Promise.all(burst.map(value => post(url, value)));
  assert(responses.every(response => response.status === 200));
  assert.equal(service.spool.status().reports, 0, 'an online database must absorb an admitted HTTP burst without spooling');
  const value = report({ context: { text: 'Тест 🎬' } });
  assert.equal((await post(url, value)).status, 200);
  assert.equal((await post(url, value)).status, 200);
  assert.equal((await post(url, { ...value, reason: 'other' })).status, 409);
  const secondStore = createStore(env);
  const b = await (await fixture(t, { store: secondStore })).start();
  await until(async () => (await (await fetch(b.url + '/healthz')).json()).database);
  assert.equal((await post(b.url, value)).status, 200);
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({ host: env.DB_HOST, port: Number(env.DB_PORT), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME });
  try {
    const [rows] = await conn.execute('SELECT payload FROM rte_diagnostic_reports WHERE id=?', [value.id]);
    assert.equal(rows.length, 1); assert.deepEqual(JSON.parse(rows[0].payload), value);
    await store.cleanup(Date.now() + 1000);
    const [remaining] = await conn.execute('SELECT id FROM rte_diagnostic_reports WHERE id=?', [value.id]);
    assert.equal(remaining.length, 0);
    assert.equal(service.spool.status().reports, 0);
  } finally { await conn.end(); }
});
