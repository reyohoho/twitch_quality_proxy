#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto, randomUUID } = require('node:crypto');
const { createDiagnosticId, createDiagnosticRecorder, recordDiagnosticProxyCheck, createDiagnosticsDelivery } = require('../src/core/diagnostics');
const assertDiagnosticReport = require('./assert-diagnostic-report');
const core = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics.js'), 'utf8');
const content = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics-content.js'), 'utf8');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
assert.match(createDiagnosticId(), uuid);
const olderBrowser = vm.createContext({ crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } });
vm.runInContext(core, olderBrowser);
assert.match(vm.runInContext('createDiagnosticId()', olderBrowser), uuid);
const recorder = createDiagnosticRecorder('test');
const checkRecorder = createDiagnosticRecorder('test');
const checking = recordDiagnosticProxyCheck(checkRecorder, null, { status: 'checking' });
const selected = recordDiagnosticProxyCheck(checkRecorder, checking, { status: 'active', failed: 1, observe: true });
assert.match(selected.attempt, uuid);
assert.equal(selected.attempt, checking.attempt);
assert.equal(checkRecorder.proxyCheck, selected);
assert.equal(recordDiagnosticProxyCheck({ record() { throw Error('fixture'); } }, null, {}), null, 'diagnostics cannot break routing');
recorder.record('unknown', undefined);
assert.equal(recorder.events[0].data, null, 'undefined must not remove required event.data from serialized JSON');
const cleaned = recorder.clean({ token: 'secret', cookie: 'secret', headers: { Authorization: 'secret' }, url: 'https://test.invalid/segment.ts?token=secret', message: 'Bearer secret' });
assert(!JSON.stringify(cleaned).includes('secret'));
for (let i = 0; i < 150; i++) recorder.record('bounded', { i });
assert.equal(recorder.events.length, 128);
assert(recorder.dropped > 0);

(async () => {
    let now = Date.now();
    const state = { unrelatedSetting: 'preserve', diagnosticsEnabled: false };
    const storage = {
        async get(keys) { return keys ? Object.fromEntries(keys.map(key => [key, state[key]])) : { ...state }; },
        async set(data) { Object.assign(state, data); }, async remove(key) { delete state[key]; }
    };
    const report = { id: randomUUID(), createdAt: now };
    let delivery = createDiagnosticsDelivery(storage, async () => { throw Error('offline'); }, ['https://example.invalid'], () => now);
    const [diagId] = await Promise.all([delivery.getInstallationId(), delivery.enqueue(report)]);
    assert.match(diagId, uuid);
    assert.equal(state['rteDiagnosticReport:' + report.id].report.installationId, diagId, 'UI and concurrent first report share one persistent Diag ID');
    await delivery.drain();
    assert(state['rteDiagnosticReport:' + report.id], 'failed delivery remains durable');
    const installation = state.rteDiagnosticInstallation;
    now += 80000;
    delivery = createDiagnosticsDelivery(storage, async () => ({ ok: true, json: async () => ({ accepted: true, id: report.id }) }), ['https://example.invalid'], () => now);
    await delivery.drain();
    assert.equal(await delivery.getInstallationId(), diagId, 'Diag ID survives transport recreation and delivery');
    assert(!state['rteDiagnosticReport:' + report.id], 'a recreated transport recovers the persisted queue');
    assert.equal(state.rteDiagnosticInstallation, installation);
    for (let i = 0; i < 40; i++) await delivery.enqueue({ id: randomUUID(), createdAt: now + i });
    assert.equal(Object.keys(state).filter(k => k.startsWith('rteDiagnosticReport:')).length, 32);
    assert.equal(await delivery.enqueue({ id: randomUUID(), createdAt: now }), true, 'legacy opt-out cannot disable automatic diagnostics');
    delivery = createDiagnosticsDelivery(storage, async (_url, options) => ({ ok: true, json: async () => ({ accepted: true, id: JSON.parse(options.body).id }) }), ['https://example.invalid'], () => now);
    await delivery.drain();
    assert.equal(Object.keys(state).filter(k => k.startsWith('rteDiagnosticReport:')).length, 30, 'legacy opt-out cannot prevent delivery');
    assert.equal(state.unrelatedSetting, 'preserve');

    const listeners = new Map(), calls = [], intervals = [], timers = [];
    const window = { addEventListener(type, fn) { listeners.set(type, fn); }, dispatchEvent(event) { listeners.get(event.type)?.(event); } };
    const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
    const pageHooks = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics-page.js'), 'utf8');
    const main = vm.createContext({ console: { ...quiet }, window: { addEventListener() {} }, document: { addEventListener() {} },
        navigator: {}, performance: { now: () => 0 }, location: { pathname: '/test' }, AbortSignal, addEventListener() {}, setInterval() {} });
    vm.runInContext(core + '\n' + pageHooks + '\ninstallDiagnosticHooks("main", false);', main);
    const workerEvents = [];
    const worker = vm.createContext({ console: { ...quiet }, URL, queueMicrotask, performance: { now: () => 0 }, addEventListener() {}, setInterval() {},
        fetch: () => Promise.reject(new TypeError('CDN unreachable')), postMessage: message => workerEvents.push(message.event) });
    assert.equal(typeof main.__rteDiagnosticWorkerSource, 'string');
    let importAvailable = true;
    const startupEvents = [];
    const startupWorker = vm.createContext({ console: { ...quiet }, URL, queueMicrotask, performance: { now: () => 0 },
        addEventListener() {}, setInterval() {},
        postMessage(message) { startupEvents.push(message.event); importAvailable = false; },
        importScripts() { assert(importAvailable, 'RTE must not revoke its bootstrap blob before importScripts runs'); }
    });
    vm.runInContext(main.__rteDiagnosticWorkerSource + '\nconsole.log("[AD DEBUG] hookWorkerFetch (vaft)");\nimportScripts("blob:bootstrap");', startupWorker);
    await new Promise(setImmediate);
    assert.equal(startupEvents.length, 1, 'startup diagnostics are still delivered after the original bootstrap');
    startupWorker.postMessage = () => { throw Error('unavailable diagnostic bridge'); };
    startupWorker.queueMicrotask = job => assert.doesNotThrow(job, 'deferred telemetry failures cannot escape into player code');
    vm.runInContext('__rteDiagnostics.record("test", {});', startupWorker);
    vm.runInContext(main.__rteDiagnosticWorkerSource + '\nthis.failed = fetch("https://video-weaver.example.ttvnw.net/segment.ts").catch(() => {});', worker);
    await worker.failed;
    await new Promise(resolve => setImmediate(resolve));
    assert(workerEvents.some(event => event.type === 'network.error' && event.data.host === 'video-weaver.example.ttvnw.net'), 'handled CDN worker failures remain observable without extra host grants');
    const ctx = vm.createContext({ console: quiet, window, navigator: { userAgent: 'Local test', platform: 'test' },
        crypto: webcrypto, TextEncoder, AbortController, queueMicrotask, browser: {}, Date: class extends Date { static now() { return now; } },
        CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
        localStorage: { getItem() { return null; }, setItem() {} },
        document: { addEventListener() {} }, setInterval(fn, delay) { intervals.push(delay); }, setTimeout(fn, delay) { timers.push({ fn, delay }); return timers.length; },
        storage: { async get() { throw Error('legacy settings must not gate startup'); } },
        api: { runtime: { getURL() { return 'chrome-extension://local-test/'; }, async sendMessage(message) { calls.push(message.report); return { accepted: true }; } } }
    });
    vm.runInContext(core + '\n' + content + '\nglobalThis.diagnostics = startContentDiagnostics({api,userscript:false,version:"test",getContext:()=>({})});', ctx);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0].reason, 'startup');
    assert.equal(calls[0].platform, 'chromium', 'Chromium can expose browser as well as chrome');
    listeners.get('rte-diagnostic')({ detail: JSON.stringify({ source: 'main', type: 'video.error', data: { code: 2 } }) });
    assert.equal(timers.length, 1, 'an error immediately after startup must schedule delivery, not wait five minutes');
    const earlyErrorTimer = timers.shift();
    assert(earlyErrorTimer.delay >= 15000 && earlyErrorTimer.delay <= 15001, 'early errors respect the existing 15-second report spacing');
    now += earlyErrorTimer.delay; earlyErrorTimer.fn(); await new Promise(setImmediate);
    assert.equal(calls.at(-1).reason, 'error');
    assert(calls.at(-1).events.some(e => e.type === 'video.error'));
    listeners.get('rte-diagnostic')({ detail: JSON.stringify({ source: 'main', type: 'video.recovered', data: { ms: 20000 } }) });
    assert.equal(timers.length, 1, 'natural playback recovery must schedule a report before later traffic replaces the event');
    const recoveredTimer = timers.shift();
    now += recoveredTimer.delay; recoveredTimer.fn(); await new Promise(setImmediate);
    assert.equal(calls.at(-1).reason, 'recovery');
    assert(calls.at(-1).events.some(e => e.type === 'video.recovered'));
    listeners.get('rte-diagnostic')({ detail: JSON.stringify({ source: 'main', type: 'recovery.progress', data: { attempt: 1 } }) });
    assert.equal(timers.length, 1, 'recovery completion schedules a report even inside the usual error throttle');
    assert(timers[0].delay <= 15001, 'recovery evidence is sent before the recorder ring can fill');
    now += timers[0].delay; timers[0].fn(); await new Promise(setImmediate);
    assert.equal(calls.at(-1).reason, 'recovery');
    assert(calls.at(-1).events.some(e => e.type === 'recovery.progress'));
    now += 1000;
    ctx.diagnostics.recorder.record('console.log', ['[ReYohoho] breadcrumb']);
    await ctx.diagnostics.flush('periodic');
    assert.equal(calls.at(-1).events.length, 0, 'normal summaries do not upload every console/video sample');
    now += 1000;
    ctx.diagnostics.recorder.record('video.freeze', { ahead: 0 });
    await ctx.diagnostics.flush('error');
    assert(calls.at(-1).events.some(event => event.type === 'console.log'), 'an error retains pre-summary breadcrumbs');
    assert(calls.at(-1).events.some(event => event.type === 'video.freeze'));
    for (const value of calls) assertDiagnosticReport(JSON.parse(JSON.stringify(value)));
    const validReport = JSON.parse(JSON.stringify(calls[0]));
    for (const invalid of [
        { ...validReport, extra: true },
        { ...validReport, schema: 2 },
        { ...validReport, id: 'invalid' },
        { ...validReport, context: [] },
        { ...validReport, context: { message: 'x'.repeat(4097) } },
        { ...validReport, events: [{ at: now, source: 'test', type: 'missing-data' }] }
    ]) assert.throws(() => assertDiagnosticReport(invalid), 'malformed reports must fail the public schema check');
    assert(intervals.includes(300000), 'bounded normal cadence');
    now += 1000;
    ctx.diagnostics.recorder.record('video.start', { ms: 850 });
    await ctx.diagnostics.flush('periodic');
    assert(calls.at(-1).events.some(event => event.type === 'video.start'), 'healthy startup duration reaches ordinary summaries');
    now += 1000;
    const send = ctx.api.runtime.sendMessage;
    let acknowledge;
    ctx.api.runtime.sendMessage = message => { calls.push(message.report); return new Promise(resolve => { acknowledge = resolve; }); };
    const slowFlush = ctx.diagnostics.flush('periodic');
    now += 1000;
    ctx.diagnostics.recorder.record('network.error', { status: 503 });
    now += 1000;
    acknowledge({ accepted: true }); await slowFlush;
    ctx.api.runtime.sendMessage = send;
    await ctx.diagnostics.flush('periodic');
    assert(calls.at(-1).events.some(event => event.type === 'network.error'), 'events arriving during queue acknowledgment are not skipped');
    ctx.api.runtime.getURL = () => 'moz-extension://local-test/';
    await ctx.diagnostics.flush('periodic');
    assert.equal(calls.at(-1).platform, 'firefox');
    ctx.diagnostics.recorder.record('console.log', ['pending']);
    let complete;
    ctx.api.runtime.sendMessage = () => new Promise(resolve => { complete = resolve; });
    const pending = ctx.diagnostics.flush('error');
    complete({ accepted: false }); await pending;
    assert(ctx.diagnostics.recorder.events.some(event => event.type === 'console.log'), 'failed flush retains breadcrumbs for retry');
    for (const file of ['content.js', 'core/diagnostics.js', 'core/diagnostics-content.js', 'core/diagnostics-background.js', 'core/diagnostics-page.js', 'core/ui-panel.js']) {
        const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
        assert(!/diagnosticsEnabled|reyohoho_diagnostics_enabled|reyohoho-diagnostics-toggle/.test(source), file + ' must not retain an opt-out gate');
    }
    for (const nativeCommand of [false, true]) {
        const hooks = new Map(), copied = [];
        const field = { value: '', addEventListener: (type, fn) => hooks.set(type, fn), focus() { this.focused = true; }, select() { this.selected = true; } };
        const button = { disabled: true, setAttribute(name, value) { this[name] = value; }, addEventListener: (type, fn) => hooks.set(type, fn) };
        const status = { textContent: '' };
        const panel = { querySelector: selector => selector === '.reyohoho-diag-id' ? field : selector === '.reyohoho-diag-copy' ? button : status };
        const ui = vm.createContext({ createDiagnosticId, window: nativeCommand ? { CommandEvent: class {} } : {},
            navigator: { clipboard: { async writeText(text) { copied.push(text); } } }, setTimeout() { return 1; }, clearTimeout() {} });
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/core/ui-panel.js'), 'utf8'), ui);
        await ui.setupDiagnosticId(panel, async () => diagId);
        assert.equal(field.value, diagId);
        assert.equal(button.disabled, false);
        assert.equal(button.commandfor, field.id);
        assert.equal(hooks.has('click'), !nativeCommand, 'native commands and click fallback cannot both copy');
        const copy = hooks.get(nativeCommand ? 'command' : 'click');
        await copy();
        assert.deepEqual(copied, [diagId]);
        assert.equal(status.textContent, 'Diag ID скопирован');
        ui.navigator.clipboard.writeText = async () => { throw Error('permission denied'); };
        await copy();
        assert(field.focused && field.selected, 'denied clipboard access leaves the full ID available for manual copy');
        assert(status.textContent.includes('Не удалось скопировать'));
        await ui.setupDiagnosticId(panel, async () => '<unsafe>');
        assert.equal(field.value, 'Недоступен', 'an invalid response is not displayed as a support ID');
    }
    console.log('diagnostics-selfcheck: ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
