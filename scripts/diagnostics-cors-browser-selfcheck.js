#!/usr/bin/env node
// Optional real-browser check: two loopback receivers, no host permissions and no production traffic.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rte-cors-browser-'));
    let child, timeout, resolveResult;
    const result = new Promise(resolve => { resolveResult = resolve; });
    let denied = 0, allowed = 0;
    const servers = [false, true].map(cors => http.createServer(async (req, res) => {
        if (cors) res.setHeader('Access-Control-Allow-Origin', '*');
        let body = ''; for await (const chunk of req) body += chunk;
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/result') { resolveResult(JSON.parse(body)); res.end('{}'); return; }
        const report = JSON.parse(body);
        if (cors) allowed++; else denied++;
        res.end(JSON.stringify({ accepted: true, id: report.id }));
    }));
    try {
        for (const server of servers) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const endpoints = servers.map(server => `http://127.0.0.1:${server.address().port}/api/diagnostics/reports`);
        const extension = path.join(dir, 'extension'); fs.mkdirSync(extension);
        fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Local CORS self-check', version: '1.0', permissions: ['storage'], background: { service_worker: 'background.js' } }));
        const core = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics.js'), 'utf8');
        const report = { id: randomUUID(), createdAt: Date.now(), sessionId: randomUUID() };
        fs.writeFileSync(path.join(extension, 'background.js'), core + `
(async () => {
    await chrome.storage.local.set({ rteDiagnosticInstallation: '00000000-0000-4000-8000-000000000000' });
    const delivery = createDiagnosticsDelivery(chrome.storage.local, fetch.bind(globalThis), ${JSON.stringify(endpoints)});
    await delivery.enqueue(${JSON.stringify(report)});
    await delivery.drain();
    const all = await chrome.storage.local.get(null);
    await fetch('${endpoints[1].replace('/api/diagnostics/reports', '/result')}', { method: 'POST', headers: {'Content-Type': 'text/plain'}, body: JSON.stringify({pending: Object.keys(all).filter(k => k.startsWith('rteDiagnosticReport:')).length}) });
})();`);
        child = spawn(process.env.CHROMIUM || 'chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--no-proxy-server', '--user-data-dir=' + path.join(dir, 'profile'), '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank'], { stdio: 'ignore' });
        const failure = new Promise((_, reject) => {
            child.once('error', reject);
            timeout = setTimeout(() => reject(new Error('Chromium CORS self-check timed out')), 25000);
        });
        const value = await Promise.race([result, failure]);
        assert.equal(value.pending, 0, 'only a readable CORS acknowledgment removes the report');
        assert.equal(denied, 1, 'the first receiver was reached but its response failed CORS');
        assert.equal(allowed, 1, 'fallback receiver acknowledged without host permissions');
        console.log('diagnostics-cors-browser-selfcheck: ok (real Chromium, no host grants)');
    } finally {
        clearTimeout(timeout);
        if (child && child.exitCode === null) {
            const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited;
        }
        for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
