#!/usr/bin/env node
// Cookie APIs only; all external DNS is blocked and profiles contain fixture credentials only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { getTwitchAuthCookie } = require('../src/core/proxy-checker');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rte-cookie-check-'));
    let browser, timer;
    const waiting = new Map();
    const receiver = http.createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        let body = ''; for await (const chunk of req) body += chunk;
        try { const value = JSON.parse(body); waiting.get(value.name)?.(value); res.end('{}'); }
        catch (_) { res.writeHead(400); res.end(); }
    });
    try {
        await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
        for (const [name, grant, origin, denied] of [
            ['wildcard', 'https://*.twitch.tv/*', 'https://www.twitch.tv/', null],
            ['www-only', 'https://www.twitch.tv/*', 'https://www.twitch.tv/', 'https://twitch.tv/'],
            ['root-only', 'https://twitch.tv/*', 'https://twitch.tv/', 'https://www.twitch.tv/'],
            ['no-hosts', null, null, null]
        ]) {
            const extension = path.join(dir, name); fs.mkdirSync(extension);
            fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Cookie fixture', version: '1.0',
                permissions: ['cookies'], host_permissions: grant ? [grant] : [], background: { service_worker: 'background.js' } }));
            fs.writeFileSync(path.join(extension, 'background.js'), `${getTwitchAuthCookie.toString()}
                (async () => {
                    const result = { name: ${JSON.stringify(name)} };
                    globalThis.__rteDiagnostics = { record(type, data) { result.access = data; } };
                    try { await getTwitchAuthCookie(chrome.cookies, chrome.permissions); } catch (_) {}
                    result.anonymous = result.access;
                    try {
                        const origin = ${JSON.stringify(origin)};
                        if (origin) await chrome.cookies.set({ url: origin, domain: '.twitch.tv', name: 'auth-token', value: 'fixture-value', secure: true });
                        let cookie;
                        try { cookie = await getTwitchAuthCookie(chrome.cookies, chrome.permissions); }
                        catch (error) { if (origin) throw error; }
                        result.found = cookie?.value === 'fixture-value';
                        const denied = ${JSON.stringify(denied)};
                        if (denied) {
                            try { await chrome.cookies.get({ url: denied, name: 'auth-token' }); result.restricted = false; }
                            catch (_) { result.restricted = true; }
                        }
                    } catch (error) { result.error = error.message; }
                    await fetch('http://127.0.0.1:${receiver.address().port}/result', {
                        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(result)
                    });
                })();`);
            let logs = '';
            const received = new Promise(resolve => waiting.set(name, resolve));
            browser = spawn(process.env.CHROMIUM || 'chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
                '--disable-background-networking', '--disable-sync', '--no-proxy-server', '--enable-logging=stderr',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
                '--user-data-dir=' + path.join(dir, name + '-profile'), '--disable-extensions-except=' + extension,
                '--load-extension=' + extension, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
            browser.stderr.on('data', chunk => { logs = (logs + chunk).slice(-4000); });
            const failure = new Promise((_, reject) => {
                browser.once('error', reject);
                timer = setTimeout(() => reject(Error(name + ' timed out: ' + logs)), 20000);
            });
            const result = await Promise.race([received, failure]); clearTimeout(timer);
            assert.equal(result.error, undefined, name + ': ' + result.error);
            assert.equal(result.found, !!origin, name + ' reads only a granted session');
            assert.equal(result.anonymous.result, origin ? 'absent' : 'unreadable');
            assert.equal(result.access.result, origin ? 'present' : 'unreadable');
            assert.equal(result.access.apiGranted, true);
            for (const entry of result.access.origins) {
                assert.equal(entry.granted, grant === 'https://*.twitch.tv/*' || entry.origin === origin);
            }
            assert(!JSON.stringify(result).includes('fixture-value'), 'session value never enters telemetry');
            if (denied) assert.equal(result.restricted, true, 'fixture actually denies the other host');
            const exited = new Promise(resolve => browser.once('exit', resolve)); browser.kill('SIGTERM'); await exited; browser = null;
        }
        console.log('proxy-cookie-browser-selfcheck: ok (real Chromium, wildcard/www/root/no-hosts, anonymous/present/unreadable)');
    } finally {
        clearTimeout(timer);
        if (browser && browser.exitCode === null) { const exited = new Promise(resolve => browser.once('exit', resolve)); browser.kill('SIGTERM'); await exited; }
        receiver.closeAllConnections(); await new Promise(resolve => receiver.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
