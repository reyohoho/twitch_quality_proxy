#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDiagnosticsDelivery } = require('../src/core/diagnostics.js');
const root = path.join(__dirname, '..');
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

// An ordinary telemetry POST must not turn an update into a request for more website access.
const chromium = read('src/platform/chromium/manifest.json');
const firefox = read('src/platform/firefox/manifest.json');
assert.deepEqual(chromium.host_permissions, [
    'https://*.twitch.tv/*', 'https://usher.ttvnw.net/*', 'wss://irc-ws.chat.twitch.tv/*',
    'wss://ext.rte.net.ru/*', 'https://ext.rte.net.ru/*'
]);
assert.deepEqual(firefox.permissions.filter(permission => permission.includes('://')), [
    'https://usher.ttvnw.net/*', 'https://*.twitch.tv/*', 'https://ext.rte.net.ru/*'
]);
for (const manifest of [chromium, firefox]) {
    const granted = [...(manifest.permissions || []), ...(manifest.host_permissions || [])];
    assert(!granted.some(permission => /rtp-anal|luminous|perfprod|https:\/\/\*\.ttvnw/.test(permission)));
}

(async () => {
    const data = { rteDiagnosticInstallation: '00000000-0000-4000-8000-000000000000' };
    const storage = {
        async get(keys) { return keys ? Object.fromEntries(keys.map(key => [key, data[key]])) : { ...data }; },
        async set(values) { Object.assign(data, values); },
        async remove(key) { delete data[key]; }
    };
    const calls = [];
    const report = { id: '00000000-0000-4000-8000-000000000001', createdAt: Date.now() };
    const delivery = createDiagnosticsDelivery(storage, async (url, options) => {
        calls.push(url);
        assert.equal(options.mode, 'cors');
        assert.equal(options.credentials, 'omit');
        assert.deepEqual(options.headers, { 'Content-Type': 'text/plain;charset=UTF-8' });
        assert.equal(options.redirect, 'error');
        return calls.length === 1 ? { ok: false, status: 503 }
            : { ok: true, json: async () => ({ accepted: true, id: report.id }) };
    }, ['https://first.example.test/api/diagnostics/reports', 'https://second.example.test/api/diagnostics/reports']);
    assert.equal(await delivery.enqueue(report), true);
    await delivery.drain();
    assert.equal(calls.length, 2, 'normal CORS transport retains endpoint failover');
    assert(!Object.keys(data).some(key => key.startsWith('rteDiagnosticReport:')), 'remove only after receiver acknowledgment');
    console.log('diagnostics-permissions-selfcheck: ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
