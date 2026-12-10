#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/core/vaft.js'), 'utf8');
const start = source.indexOf('    function hookWindowWorker()');
const end = source.indexOf('// ============================================', start);
const wrapper = source.slice(start, end);
const quiet = { log() {}, warn() {}, error() {} };

function fixture(original, options, diagnostics) {
    const blobs = new Map(), messages = [];
    let reads = 0;
    class TestURL extends URL {
        static createObjectURL(blob) { const url = 'blob:https://www.twitch.tv/generated-' + blobs.size; blobs.set(url, blob.text); return url; }
        static revokeObjectURL() {}
    }
    class Worker {
        constructor(url, options) { this.url = url; this.options = options; this.listeners = new Map(); }
        addEventListener(type, fn) { this.listeners.set(type, fn); }
    }
    const ctx = vm.createContext({ URL: TestURL, console: quiet, Worker, options, original, __rteDiagnostics: diagnostics,
        Blob: class { constructor(parts) { this.text = parts.join(''); } },
        XMLHttpRequest: class {
            open(method, url) { this.url = url; }
            overrideMimeType() {}
            send() { reads++; this.responseText = blobs.get(this.url) || original; }
        },
        localStorage: { getItem() { return null; } },
        getCleanWorker: worker => worker, getWorkersForReinsert: () => [], reinsertWorkers: worker => worker,
        isValidWorker: () => true, maskAsNative: fn => fn,
        twitchWorkers: [], injectedBlobUrl: null, originalRevokeObjectURL: null,
        ReloadPlayerAfterAd: false, ReloadCooldownSeconds: 15, DisableReloadCap: false, EarlyReloadPollThreshold: 3,
        PinBackupPlayerType: false, PreferLowQualityBackup: false, FastAutoplayFirstTry: false, BackupSwapFirst: false,
        DisableAdSpoofing: false, SoftReloadNoStrip: false, ForceAccessTokenPlayerType: '', GQLDeviceID: null,
        AuthorizationHeader: null, ClientIntegrityHeader: null, ClientVersion: null, ClientSession: null });
    ctx.window = ctx;
    for (const [, name] of wrapper.matchAll(/\$\{(\w+)\.toString\(\)\}/g)) {
        ctx[name] = new Function(`return function ${name}() {};`)();
    }
    ctx.hookWorkerFetch = function hookWorkerFetch() { self.hookCount = (self.hookCount || 0) + 1; };
    vm.runInContext(wrapper + '\nhookWindowWorker(); this.worker = new Worker("blob:https://www.twitch.tv/original", options);', ctx);
    return { ctx, blobs, messages, reads: () => reads, script: blobs.get(ctx.worker.url) };
}

const original = `'use strict';
importScripts('fixture-original');
self.originalStrict = (function () { return this === undefined; })();
postMessage({ loaded: true });`;
const f = fixture(original);
for (const diagnostics of [{}, { record: 1 }, { record() { throw Error('foreign telemetry hook'); } }]) {
    assert.doesNotThrow(() => fixture(original, undefined, diagnostics), 'optional telemetry cannot reject Worker construction');
}
assert.equal(f.reads(), 1, 'source is prefetched once, not fetched again after URL revocation');
assert.equal(f.ctx.worker.__rteWorkerHooks.vaft, 'injected');
const events = [], warnings = [];
function worker(script, bootstrapFails = false) {
    const ctx = vm.createContext({ console: { ...quiet, warn: (...args) => warnings.push(args) },
        setInterval() {}, addEventListener() {}, postMessage: data => events.push(data),
        fetch() {}, bootstrapFails });
    ctx.self = ctx;
    ctx.importScripts = () => vm.runInContext('const pendingFetchRequests = new Map(); var workerString = "foreign"; self.foreignLoaded = true;', ctx);
    if (bootstrapFails) script = script.replace('hookWorkerFetch();', 'throw new Error("fixture-bootstrap");');
    vm.runInContext(script, ctx);
    return ctx;
}
assert.throws(() => worker('const pendingFetchRequests = new Map();\n' + original), /already been declared/,
    'negative control reproduces the old global binding collision');
const loaded = worker(f.script);
assert.equal(loaded.foreignLoaded, true, 'a foreign imported script may declare pendingFetchRequests');
assert.equal(loaded.originalStrict, true, 'original directive prologue is preserved');
assert.equal(loaded.hookCount, 1);
assert.equal(loaded.hookWorkerFetch, undefined, 'injected functions do not leak to the worker global scope');
assert.equal(events.length, 1, 'original worker starts exactly once');
const fallback = worker(f.script, true);
assert.equal(fallback.foreignLoaded, true, 'bootstrap failure cannot suppress original worker startup');
assert.equal(warnings.length, 1);
assert.equal(fixture(original, { type: 'module' }).script, undefined, 'module workers are not rewritten as classic workers');
const existing = fixture('/* reyohoho-vaft-worker-v1 */ self.existing = true;');
for (const coordinated of [true, false]) {
    const crash = fixture(original);
    let now = 100000, lastReloadAt = 0, reloads = 0;
    crash.ctx.Date = { now: () => now };
    crash.ctx.playerBufferState = { lastReloadAt: 0 };
    if (coordinated) crash.ctx.__reyohohoPlayerRecovery = { canReload: source => {
        assert.equal(source, 'worker');
        return !lastReloadAt || now - lastReloadAt >= 15000;
    } };
    crash.ctx.doTwitchPlayerTask = () => { reloads++; lastReloadAt = now; crash.ctx.playerBufferState.lastReloadAt = now; };
    crash.ctx.worker.listeners.get('error')({ message: 'fixture WASM crash' });
    vm.runInContext('this.second = new Worker("blob:https://www.twitch.tv/second");', crash.ctx);
    crash.ctx.second.listeners.get('error')({ message: 'second worker failed too' });
    assert.equal(reloads, 1, 'separate crashed workers cannot repeatedly reload the same player in one cooldown');
    now += 15000;
    vm.runInContext('this.third = new Worker("blob:https://www.twitch.tv/third");', crash.ctx);
    crash.ctx.third.listeners.get('error')({ message: 'later independent failure' });
    assert.equal(reloads, 2, 'later worker failures can still recover');
}
assert.equal(existing.script, undefined, 'already instrumented source is reused');
assert.equal(existing.ctx.worker.__rteWorkerHooks.vaft, 'preexisting');
assert.equal(fixture('function hookWorkerFetch() {}').script, undefined, 'known foreign VAFT source is not injected twice');

// The maintained sync patch must regenerate the exact shipping wrapper without fetching upstream.
const syncSource = fs.readFileSync(path.join(__dirname, 'sync-vaft.js'), 'utf8');
const sync = vm.createContext({ require, __dirname, console });
vm.runInContext(syncSource.slice(0, syncSource.indexOf('async function main()')), sync);
assert.equal(typeof sync.applyWorkerCoexistencePatches, 'function');
console.log('vaft-worker-selfcheck: ok (binding isolation, imported foreign source, strict original, fallback, single fetch, module/reinjection guards)');

if (process.argv.includes('--browser')) browserCheck(f.script).catch(error => { console.error(error); process.exitCode = 1; });
async function browserCheck(script) {
    const http = require('node:http'), os = require('node:os'), { spawn } = require('node:child_process');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rte-worker-check-'));
    let browser, timer, complete;
    const result = new Promise(resolve => { complete = resolve; });
    const server = http.createServer(async (req, res) => {
        if (req.url === '/result') {
            let body = ''; for await (const chunk of req) body += chunk;
            res.end('{}'); complete(JSON.parse(body)); return;
        }
        if (req.url === '/fixture-original') {
            res.setHeader('Content-Type', 'application/javascript');
            res.end('const pendingFetchRequests = new Map(); var workerString = "foreign"; self.foreignLoaded = true;'); return;
        }
        const payload = script.replace("importScripts('fixture-original')", `importScripts('http://127.0.0.1:${server.address().port}/fixture-original')`)
            + '\npostMessage({ strict: self.originalStrict, foreign: self.foreignLoaded, hooks: self.hookCount, leaked: typeof hookWorkerFetch });';
        res.setHeader('Content-Type', 'text/html');
        res.end(`<script>
            const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(payload)}], { type: 'application/javascript' })));
            worker.onmessage = async event => {
                if (!('strict' in event.data)) return;
                await fetch('/result', { method: 'POST', body: JSON.stringify(event.data) }); worker.terminate();
            };
            worker.onerror = async event => { await fetch('/result', { method: 'POST', body: JSON.stringify({ error: event.message }) }); };
        </script>`);
    });
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        browser = spawn(process.env.CHROMIUM || 'chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
            '--disable-background-networking', '--disable-sync', '--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + profile,
            `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
        const failed = new Promise((_, reject) => { browser.once('error', reject); timer = setTimeout(() => reject(Error('Worker browser check timed out')), 20000); });
        const actual = await Promise.race([result, failed]);
        assert.deepEqual(actual, { strict: true, foreign: true, hooks: 1, leaked: 'undefined' });
        console.log('vaft-worker-selfcheck: real Chromium Worker/importScripts coexistence OK');
    } finally {
        clearTimeout(timer);
        if (browser && browser.exitCode === null) { const exit = new Promise(resolve => browser.once('exit', resolve)); browser.kill('SIGTERM'); await exit; }
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        fs.rmSync(profile, { recursive: true, force: true });
    }
}
