#!/usr/bin/env node
// Real built extension -> synthetic Twitch document -> loopback receiver. No production requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const { spawn, execFileSync } = require('node:child_process');
const assertDiagnosticReport = require('./assert-diagnostic-report');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rte-diagnostics-extension-'));
    let child, timer, logs = '', pageHits = 0;
    let accept, acceptId;
    const received = new Promise(resolve => { accept = resolve; });
    const receivedId = new Promise(resolve => { acceptId = resolve; });
    const receiver = http.createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        let body = ''; for await (const chunk of req) body += chunk;
        try {
            const report = JSON.parse(body);
            assertDiagnosticReport(report);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ accepted: true, id: report.id }));
            accept(report);
            if (report.events.some(event => event.type === 'recovery.diag-id-selfcheck')) acceptId(report);
        } catch (error) { res.writeHead(400); res.end(JSON.stringify({ error: error.message })); }
    });
    let page;
    try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.twitch.tv', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
        page = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (_req, res) => {
            pageHits++;
            res.setHeader('Content-Type', 'text/html');
            res.end('<!doctype html><html><head><title>Local diagnostics check</title></head><body><main>Local player fixture</main></body></html>');
        });
        await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
        await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
        const extension = path.join(dir, 'extension');
        fs.cpSync(path.join(__dirname, '../dist/chromium'), extension, { recursive: true });
        const background = path.join(extension, 'background.js');
        const original = fs.readFileSync(background, 'utf8');
        const patched = original.replace(/const DIAGNOSTICS_ENDPOINTS = [^\n]+;/, `const DIAGNOSTICS_ENDPOINTS = ['http://127.0.0.1:${receiver.address().port}/api/diagnostics/reports'];`);
        assert.notEqual(patched, original, 'only the test copy uses the local receiver');
        fs.writeFileSync(background, patched);
        const content = path.join(extension, 'content.js');
        fs.appendFileSync(content, `
(async () => {
    if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    const panel = createSettingsPanel(true, false, {status:'unknown'}, {
        getDiagnosticId: async () => (await chrome.runtime.sendMessage({type:'getDiagnosticId'})).installationId
    });
    document.body.append(panel);
    const field = panel.querySelector('.reyohoho-diag-id');
    for (let i=0;i<100 && field.value==='Получение…';i++) await new Promise(resolve => setTimeout(resolve, 10));
    const button = panel.querySelector('.reyohoho-diag-copy');
    button.click();
    const status = panel.querySelector('.reyohoho-diag-status');
    for (let i=0;i<100 && !status.textContent;i++) await new Promise(resolve => setTimeout(resolve, 10));
    window.dispatchEvent(new CustomEvent('rte-diagnostic', { detail: JSON.stringify({source:'main',type:'recovery.diag-id-selfcheck',data:{
        id:field.value, readOnly:field.readOnly, enabled:!button.disabled, commandFor:button.getAttribute('commandfor')===field.id,
        copyFeedback: /скопирован|скопируйте вручную/.test(status.textContent),
        commandAvailable: 'CommandEvent' in window, targetResolved: button.commandForElement === field,
        commandValue: button.command, statusText: status.textContent
    }}) }));
})();`);
        child = spawn(process.env.CHROMIUM || 'chromium', [
            '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
            '--disable-background-networking', '--disable-sync', '--no-proxy-server', '--ignore-certificate-errors',
            '--enable-logging=stderr', '--user-data-dir=' + path.join(dir, 'profile'),
            '--disable-extensions-except=' + extension, '--load-extension=' + extension,
            `--host-resolver-rules=MAP www.twitch.tv:443 127.0.0.1:${page.address().port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
            'https://www.twitch.tv/rte-diagnostics-selfcheck'
        ], { stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-24000); });
        const failure = new Promise((_, reject) => {
            child.once('error', reject);
            timer = setTimeout(() => reject(Error(`No startup report; page hits=${pageHits}\n${logs}`)), 25000);
        });
        const report = await Promise.race([received, failure]);
        const idReport = await Promise.race([receivedId, failure]);
        const idEvent = idReport.events.find(event => event.type === 'recovery.diag-id-selfcheck').data.detail;
        assert.equal(idEvent.id, idReport.installationId, 'the settings panel displays the exact report installation ID');
        assert.equal(idEvent.id, report.installationId, 'requesting the ID does not change it after startup');
        assert(idEvent.readOnly && idEvent.enabled && idEvent.commandFor, 'Diag ID has a selectable field and an enabled copy button');
        assert(idEvent.copyFeedback, 'the real copy button produces success or manual-copy feedback: ' + JSON.stringify(idEvent));
        assert(pageHits > 0, 'the synthetic Twitch document loaded');
        assert.equal(report.reason, 'startup', 'startup is sent immediately, not after five minutes');
        assert.equal(report.platform, 'chromium');
        assert.equal(report.context.path, '/rte-diagnostics-selfcheck');
        assert.equal(report.context.backgroundVersion, JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'))).version);
        assert(report.events.every(event => event.source), 'background merges schema-valid events');
        console.log('diagnostics-extension-browser-selfcheck: ok (built extension, startup -> content -> background -> receiver)');
    } finally {
        clearTimeout(timer);
        if (child && child.exitCode === null) {
            const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited;
        }
        for (const server of [page, receiver]) if (server?.listening) {
            server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
