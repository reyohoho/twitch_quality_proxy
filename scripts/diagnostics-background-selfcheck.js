#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const core = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics.js'), 'utf8');
const background = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics-background.js'), 'utf8');

function fixture() {
    const hooks = {}, reports = [];
    let finish;
    const event = name => ({ addListener(fn) { hooks[name] = fn; } });
    const api = { storage: { local: {} },
        webRequest: Object.fromEntries(['onBeforeRequest', 'onCompleted', 'onErrorOccurred', 'onBeforeRedirect'].map(name => [name, event(name)])),
        runtime: { id: 'fixture', getURL: () => 'chrome-extension://fixture/', getManifest: () => ({ version: '2.8.6' }), onMessage: event('message') },
        alarms: { onAlarm: event('alarm'), async create() {} }, tabs: { onRemoved: event('removed') } };
    const ctx = vm.createContext({ chrome: api, URL, TextEncoder, DIAGNOSTICS_ENDPOINTS: [], fetch() {},
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} } });
    vm.runInContext(core, ctx);
    ctx.createDiagnosticsDelivery = () => ({
        async enqueue(report) {
            reports.push(JSON.parse(JSON.stringify(report)));
            return new Promise((resolve, reject) => { finish = error => error ? reject(error) : resolve(true); });
        }, async drain() {}, async getInstallationId() { return '00000000-0000-4000-8000-000000000001'; }
    });
    vm.runInContext(background, ctx);
    return { reports, session(state) { ctx.__rteDiagnostics.sessionAccess = state; }, finish(error) { finish(error); },
        getId(sender = { id: 'fixture', url: 'https://www.twitch.tv/fixture', tab: { id: 1 } }) {
            return new Promise(resolve => hooks.message({ type: 'getDiagnosticId' }, sender, resolve));
        },
        network(id, ms) {
            const details = { tabId: 1, requestId: id, url: 'https://usher.ttvnw.net/' + id + '.m3u8', type: 'xmlhttprequest', timeStamp: 1000 };
            hooks.onBeforeRequest(details);
            hooks.onErrorOccurred({ ...details, timeStamp: 1000 + ms, error: 'net::ERR_NAME_NOT_RESOLVED' });
        },
        send() {
            return new Promise(resolve => hooks.message({ type: 'diagnosticReport', report: {
                schema: 1, id: randomUUID(), sessionId: randomUUID(), installationId: randomUUID(), version: '2.8.6',
                platform: 'chromium', reason: 'periodic', createdAt: Date.now(), context: {}, events: []
            } }, { id: 'fixture', url: 'https://www.twitch.tv/fixture', tab: { id: 1 } }, resolve));
        }
    };
}
const network = report => report.events.filter(e => e.type === 'network.error');
const summary = report => report.events.find(e => e.type === 'network.summary')?.data;

(async () => {
    const f = fixture();
    assert.equal((await f.getId()).installationId, '00000000-0000-4000-8000-000000000001');
    assert.equal((await f.getId({ id: 'other', url: 'https://www.twitch.tv/fixture', tab: { id: 1 } })).installationId, undefined, 'another extension cannot request the support ID');
    assert.equal((await f.getId({ id: 'fixture', url: 'https://untrusted.invalid/', tab: { id: 1 } })).installationId, undefined, 'a non-Twitch sender cannot request the support ID');
    f.network('first', 10);
    f.session({ result: 'absent', apiGranted: true, origins: [{ origin: 'https://www.twitch.tv/', lookup: 'absent', granted: true }] });
    const first = f.send();
    assert.equal(f.reports[0].context.sessionAccess.result, 'absent');
    assert.equal(f.reports[0].context.sessionAccess.origins[0].lookup, 'absent', 'safe access metadata survives context sanitization');
    f.network('during-save', 30);
    f.finish(); await first;
    const second = f.send(); f.finish(); await second;
    assert(network(f.reports[1]).some(e => e.data.path.includes('during-save')), 'events arriving during storage ACK survive for the next report');
    assert.equal(summary(f.reports[0])[0].count, 1);
    assert.equal(summary(f.reports[1])[0].count, 1);
    assert.equal(summary(f.reports[1])[0].totalMs, 30);
    assert.equal(summary(f.reports[1])[0].maxMs, 30);

    const failed = fixture();
    failed.network('before-failure', 10);
    const rejected = failed.send();
    failed.network('during-failure', 30);
    failed.finish(Error('fixture storage failure'));
    assert.equal((await rejected).accepted, false);
    const retry = failed.send(); failed.finish(); await retry;
    assert.equal(network(failed.reports[1]).length, 2, 'failed storage restores old and newly arriving evidence');
    assert.equal(summary(failed.reports[1])[0].count, 2);
    assert.equal(summary(failed.reports[1])[0].totalMs, 40);
    assert.equal(summary(failed.reports[1])[0].maxMs, 30);
    const clean = failed.send(); failed.finish(); await clean;
    assert.equal(network(failed.reports[2]).length, 0, 'accepted evidence is not replayed forever');
    console.log('diagnostics-background-selfcheck: ok (delayed ACK and failed-save event/counter retention)');
})().catch(error => { console.error(error); process.exitCode = 1; });
