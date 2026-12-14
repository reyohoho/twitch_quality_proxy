#!/usr/bin/env node
// Controlled model of AdGuard Extra 1.1.41's Worker boundary; never loads its full userscript.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const stability = read('src/core/live-stability.js');
const vaft = read('src/core/vaft.js');
const header = read('src/platform/userscript/header.js');
const diagnosticSetup = read('src/core/diagnostics.js') + '\n' + read('src/core/diagnostics-page.js')
    + '\ninstallDiagnosticHooks("main", false);';
const wrapper = vaft.slice(vaft.indexOf('    function hookWindowWorker()'), vaft.indexOf('// ============================================', vaft.indexOf('    function hookWindowWorker()')))
    .replace('const newBlobStr = `', 'const newBlobStr = `\n                    ${window.__rteDiagnosticWorkerSource || \'\'}');
function extract(name) {
    const start = vaft.indexOf('function ' + name + '(');
    let depth = 0;
    for (let i = vaft.indexOf('{', start); i < vaft.length; i++) {
        if (vaft[i] === '{') depth++;
        if (vaft[i] === '}' && --depth === 0) return vaft.slice(start, i + 1);
    }
    throw Error('Missing function: ' + name);
}
const vaftSetup = `
const workerStringConflicts = ['twitch', 'isVariantA'], workerStringReinsert = ['isVariantA', 'besuper/', '\\$' + '{patch_url}'];
let injectedBlobUrl = null, originalRevokeObjectURL;
const twitchWorkers = [], playerBufferState = {}, updateAdblockBanner = () => {}, doTwitchPlayerTask = () => {};
let ReloadPlayerAfterAd = false, ReloadCooldownSeconds = 15, DisableReloadCap = false, EarlyReloadPollThreshold = 3,
    PinBackupPlayerType = false, PreferLowQualityBackup = false, FastAutoplayFirstTry = false, BackupSwapFirst = false,
    DisableAdSpoofing = false, SoftReloadNoStrip = false, ForceAccessTokenPlayerType = '', GQLDeviceID = null,
    AuthorizationHeader = null, ClientIntegrityHeader = null, ClientVersion = null, ClientSession = null;
${[...new Set([...wrapper.matchAll(/\$\{(\w+)\.toString\(\)\}/g)].map(m => m[1]))].filter(name => name !== 'hookWorkerFetch').map(name => `function ${name}() {}`).join('\n')}
function hookWorkerFetch() { self.vaftHook = true; }
${['maskAsNative', 'getCleanWorker', 'getWorkersForReinsert', 'reinsertWorkers', 'isValidWorker', 'getWasmWorkerJs'].map(extract).join('\n')}
${wrapper}
hookWindowWorker();`;
const userscriptSetup = header.slice(header.indexOf('    const originalWorker = window.Worker;'), header.indexOf('    // ============================================\n    // INTERCEPT NOTIFICATION'));
const extraSetup = `
(function installExtraModel() {
    if (window.Worker.toString() !== nativeWorkerString) { window.extraSkipped = true; return; }
    const oldWorker = window.Worker;
    function getWasmWorkerUrl(twitchBlobUrl) {
        const req = new XMLHttpRequest(); req.open('GET', twitchBlobUrl, false); req.send();
        return req.responseText.split("'")[1];
    }
    window.Worker = class Worker extends oldWorker {
        constructor(twitchBlobUrl) {
            const jsURL = getWasmWorkerUrl(twitchBlobUrl);
            if (typeof jsURL !== 'string') { super(twitchBlobUrl); return; }
            const script = "const pendingFetchRequests = new Map();\\nfunction hookWorkerFetch() { self.extraHook = true; }\\nhookWorkerFetch();\\nimportScripts('" + jsURL + "');";
            super(URL.createObjectURL(new Blob([script])));
        }
    };
})();`;
function fixture(mode, extraFirst, rteSource) {
    const blobs = new Map(), requests = [];
    class TestURL extends URL {
        static createObjectURL(blob) { const url = 'blob:https://www.twitch.tv/' + blobs.size; blobs.set(url, blob.source); return url; }
        static revokeObjectURL(url) { blobs.delete(url); }
    }
    class Worker {
        constructor(url, options) { this.url = url; this.options = options; this.listeners = {}; }
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
        terminate() {}
    }
    const nativeWorkerString = 'function Worker() { [native code] }';
    const ctx = vm.createContext({ URL: TestURL, Worker, nativeWorkerString, location: { href: 'https://www.twitch.tv/fixture' },
        Blob: class { constructor(parts) { this.source = parts.join(''); } },
        XMLHttpRequest: class { open(method, url) { this.url = url; } overrideMimeType() {} send() { this.status = blobs.has(this.url) ? 200 : 404; this.responseText = blobs.get(this.url) || ''; } },
        console: { log() {}, warn() {}, error() {} }, setInterval() {}, setTimeout, clearTimeout,
        URLSearchParams, Request, Response, Headers, AbortController, AbortSignal, TextDecoder, ReadableStream, DOMException,
        fetch: async input => { requests.push(typeof input === 'string' ? input : input.url); return new Response('#EXTM3U\n-unmuted'); },
        localStorage: { getItem: key => key === 'reyohoho_stable_live' ? String(mode.includes('stable')) : null },
        extensionEnabled: true, proxyRoute: 'https://proxy.invalid/', liveRoute: '', workerRoutes: [
            {id: 'normal', base: 'https://proxy.invalid/', auth: true},
            {id: 'ddg', base: 'https://proxy16.eventlab.dev/', auth: false}
        ], RUSSIA_ONLY_CHANNELS: [],
        getAuthToken: () => 'fixture-only', getHideAudioOnly: () => false, notifyIntercept() {}
    });
    ctx.window = ctx;
    Object.setPrototypeOf(Worker, vm.runInContext('Function.prototype', ctx));
    vm.runInContext(`const nativeConstructor = Worker, nativeToString = Function.prototype.toString;
        Function.prototype.toString = function () { return this === nativeConstructor ? nativeWorkerString : nativeToString.call(this); };`, ctx);
    if (extraFirst) vm.runInContext(extraSetup, ctx);
    if (rteSource) vm.runInContext(rteSource, ctx);
    else {
        vm.runInContext(stability, ctx);
        if (mode.includes('userscript')) vm.runInContext(userscriptSetup, ctx);
        if (mode.includes('vaft')) vm.runInContext(vaftSetup, ctx);
    }
    if (!extraFirst) vm.runInContext(extraSetup, ctx);
    const original = TestURL.createObjectURL(new ctx.Blob(["importScripts('https://fixture.invalid/original.js');"]));
    const instance = new ctx.Worker(original, { name: 'fixture' });
    const imported = [];
    const worker = vm.createContext({ console: ctx.console, URL: TestURL, Request, Response, Headers,
        AbortController, AbortSignal, TextDecoder, ReadableStream, DOMException, setTimeout, clearTimeout, setInterval() {},
        fetch: ctx.fetch, XMLHttpRequest: ctx.XMLHttpRequest,
        addEventListener(type, fn) { if (type === 'message') (worker.messages ||= []).push(fn); }, postMessage() {} });
    worker.self = worker;
    worker.importScripts = url => {
        imported.push(url);
        if (url === 'https://fixture.invalid/original.js') { worker.originalStarts = (worker.originalStarts || 0) + 1; return; }
        if (!blobs.has(url)) throw Error('Invalid importScripts target: ' + url);
        vm.runInContext(blobs.get(url), worker);
    };
    vm.runInContext(blobs.get(instance.url), worker);
    assert.equal(worker.originalStarts, 1, 'the original worker starts exactly once');
    if (mode.includes('stable')) assert.equal(worker.__reyohohoStableLive, true, 'stable hooks still run');
    if (mode.includes('vaft')) assert(worker.vaftHook || worker.extraHook && instance.__rteWorkerHooks?.vaft === 'preexisting', 'VAFT runs or explicitly defers to the existing Extra hook');
    return { worker, ctx, instance, imported, blobs, requests };
}
(async () => {
    const rteIndex = process.argv.indexOf('--rte');
    const rteSource = rteIndex < 0 ? null : fs.readFileSync(path.resolve(process.argv[rteIndex + 1], 'src/modules/live_rewind/vod-unlock.js'), 'utf8');
    const ffzIndex = process.argv.indexOf('--ffz');
    const ffzSource = ffzIndex < 0 ? null : fs.readFileSync(path.resolve(process.argv[ffzIndex + 1], 'client/src/rte_vod_unlock.js'), 'utf8');
    let failures = 0;
    for (const mode of ['plain', 'vaft', 'stable', 'stable+vaft', 'userscript', 'userscript+vaft', 'userscript+stable', 'userscript+stable+vaft', ...(rteSource ? ['rte'] : []), ...(ffzSource ? ['ffz'] : [])]) {
        for (const extraFirst of [true, false]) {
            const label = `${mode}: ${extraFirst ? 'Extra -> ours' : 'ours -> Extra'}`;
            try {
                const result = fixture(mode, extraFirst, mode === 'rte' ? rteSource : mode === 'ffz' ? ffzSource : null);
                if (mode === 'rte' || mode === 'ffz') assert((await (await result.worker.fetch('https://fixture.cloudfront.net/test.m3u8')).text()).includes('-muted'), 'RTE VOD hook still runs');
                if (mode.includes('userscript')) {
                    await result.worker.fetch('https://usher.ttvnw.net/api/channel/hls/fixture.m3u8');
                    assert(result.requests.at(-1).startsWith('https://proxy.invalid/https://usher.ttvnw.net/'), 'userscript still routes the playlist');
                }
                if (mode === 'userscript') {
                    for (const id of ['normal', 'ddg', 'normal']) {
                        for (const receive of result.worker.messages) receive({
                            data: {type: 'reyohoho-initial-route', provider: id}, stopImmediatePropagation() {}
                        });
                        await result.worker.fetch('https://usher.ttvnw.net/api/channel/hls/fixture.m3u8');
                        const url = new URL(result.requests.at(-1));
                        assert.equal(url.host, id === 'ddg' ? 'proxy16.eventlab.dev' : 'proxy.invalid');
                        assert.equal(url.searchParams.get('auth'), id === 'ddg' ? null : 'fixture-only');
                    }
                }
                if (['stable', 'userscript', 'rte', 'ffz'].some(flag => mode.includes(flag))) {
                    const count = result.blobs.size;
                    result.instance.terminate();
                    assert.equal(result.blobs.size, count - 2 * (Number(mode.includes('stable')) + Number(mode.includes('userscript')) + Number(mode === 'rte' || mode === 'ffz')), 'all owned bootstrap blob URLs are released');
                }
                console.log(label + ': OK' + (result.ctx.extraSkipped ? ' (Extra integrity guard skips its hook)' : ''));
            } catch (error) { failures++; console.error(label + ': FAIL: ' + error.message); }
        }
    }
    assert.equal(failures, 0, 'all Worker load orders must preserve original startup and our hooks');
    if (process.argv.includes('--browser')) await browserCheck(rteSource, ffzSource);
})().catch(error => { console.error(error); process.exitCode = 1; });

async function browserCheck(rteSource, ffzSource) {
    const https = require('node:https'), os = require('node:os');
    const { spawn, execFileSync } = require('node:child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rte-worker-coexistence-'));
    const modes = ['plain', 'vaft', 'stable', 'stable+vaft', 'userscript', 'userscript+vaft', 'userscript+stable', 'userscript+stable+vaft', ...(rteSource ? ['rte'] : []), ...(ffzSource ? ['ffz'] : [])];
    const cases = modes.flatMap(mode => [true, false].map(extraFirst => ({ mode, extraFirst })));
    // Production minification renames this parameter; keep VAFT's source-string guard from rejecting the readable fixture.
    const rteStartupSource = rteSource?.replaceAll('twitchBlobUrl', 'workerUrl');
    if (rteStartupSource) {
        for (const mode of ['vaft', 'stable+vaft', 'userscript+vaft', 'userscript+stable+vaft']) {
            for (const rteFirst of [true, false]) cases.push({ mode, rteFirst, startupRace: true });
        }
    }
    // Let the main thread process the diagnostic message before the worker imports the RTE blob.
    const startupVaft = vaftSetup.replace('self.vaftHook = true;',
        'self.vaftHook = true; console.log("[AD DEBUG] hookWorkerFetch (vaft)"); const until = Date.now() + 100; while (Date.now() < until) {}');
    const results = [];
    let browser, timer, complete, logs = '';
    const done = new Promise(resolve => { complete = resolve; });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.twitch.tv', '-keyout', path.join(dir, 'key'), '-out', path.join(dir, 'cert')], { stdio: 'ignore' });
    const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'key')), cert: fs.readFileSync(path.join(dir, 'cert')) }, async (req, res) => {
        if (req.url === '/result') {
            let text = ''; for await (const chunk of req) text += chunk;
            results.push(JSON.parse(text)); res.end('{}');
            if (results.length === cases.length) complete();
            return;
        }
        if (req.url === '/cloudfront/fixture.m3u8') {
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.end('#EXTM3U\n#EXTINF:2,\nfixture-unmuted.ts'); return;
        }
        if (req.url === '/original.js') {
            res.setHeader('Content-Type', 'application/javascript');
            res.end(`(async () => {
                const body = await (await fetch('https://www.twitch.tv/cloudfront/fixture.m3u8')).text();
                postMessage({ started: true, stable: self.__reyohohoStableLive === true, vaft: self.vaftHook === true,
                    extra: self.extraHook === true, vod: body.includes('fixture-muted.ts') });
            })();`);
            return;
        }
        res.setHeader('Content-Type', 'text/html');
        const index = Number(new URL(req.url, 'https://www.twitch.tv').searchParams.get('case'));
        if (!req.url.startsWith('/case?')) {
            res.end('<!doctype html>' + cases.map((_, i) => `<iframe src="/case?case=${i}"></iframe>`).join('')); return;
        }
        const { mode, extraFirst, rteFirst, startupRace } = cases[index];
        const setups = startupRace
            ? [rteFirst ? rteStartupSource : '', diagnosticSetup, stability,
                mode.includes('userscript') ? userscriptSetup : '', startupVaft, rteFirst ? '' : rteStartupSource]
            : [extraFirst ? extraSetup : '', mode === 'rte' ? rteSource : mode === 'ffz' ? ffzSource : stability,
                mode.includes('userscript') ? userscriptSetup : '', mode.includes('vaft') ? vaftSetup : '', extraFirst ? '' : extraSetup];
        const script = `
            const nativeWorkerString = Worker.toString();
            localStorage.setItem('reyohoho_stable_live', ${JSON.stringify(String(mode.includes('stable')))});
            localStorage.setItem('reyohoho_enabled', 'true');
            const extensionEnabled = true, proxyRoute = '', liveRoute = '', workerRoutes = [], RUSSIA_ONLY_CHANNELS = [];
            function getAuthToken() { return ''; } function getHideAudioOnly() { return false; } function notifyIntercept() {}
            let sent = false;
            async function report(data) { if (sent) return; sent = true; await fetch('/result', { method: 'POST', body: JSON.stringify({ index: ${index}, ...data }) }); }
            window.onerror = message => { report({ error: String(message) }); };
            try {
                ${setups.map(setup => `(0, eval)(${JSON.stringify(setup)});`).join('\n')}
                const worker = new Worker(URL.createObjectURL(new Blob(["importScripts('https://www.twitch.tv/original.js');"], { type: 'application/javascript' })));
                worker.addEventListener('message', event => { if (event.data.started) { report({ ...event.data, extraSkipped: !!window.extraSkipped, vaftAction: worker.__rteWorkerHooks?.vaft }); worker.terminate(); } });
                worker.addEventListener('error', event => { report({ error: event.message }); worker.terminate(); });
            } catch (error) { report({ error: error.message }); }
        `;
        res.end('<!doctype html><script>' + script.replaceAll('</script', '<\\/script') + '</script>');
    });
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        browser = spawn(process.env.CHROMIUM || 'chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
            '--disable-background-networking', '--disable-sync', '--no-proxy-server', '--ignore-certificate-errors', '--enable-logging=stderr',
            '--host-resolver-rules=MAP www.twitch.tv:443 127.0.0.1:' + server.address().port + ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            '--user-data-dir=' + path.join(dir, 'profile'), 'https://www.twitch.tv/'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
        browser.stderr.on('data', data => { logs = (logs + data).slice(-5000); });
        await Promise.race([done, new Promise((_, reject) => { browser.once('error', reject); timer = setTimeout(() => reject(Error('Worker cases timed out: ' + JSON.stringify(results) + '\n' + logs)), 25000); })]);
        for (const result of results) {
            const { mode, extraFirst, rteFirst, startupRace } = cases[result.index];
            const label = startupRace ? `startup: ${rteFirst ? 'RTE -> ' + mode : mode + ' -> RTE'}`
                : `${mode}: ${extraFirst ? 'Extra -> ours' : 'ours -> Extra'}`;
            assert.equal(result.error, undefined, label + ': ' + result.error);
            assert.equal(result.started, true, label);
            if (mode.includes('stable')) assert.equal(result.stable, true, label);
            if (mode.includes('vaft')) assert(result.vaft || result.extra && result.vaftAction === 'preexisting', label + ': VAFT runs or explicitly defers to Extra');
            if (mode === 'rte' || mode === 'ffz' || startupRace) assert.equal(result.vod, true, label);
            console.log('Chromium ' + label + ': OK' + (result.extraSkipped ? ' (Extra integrity guard)' : ''));
        }
    } finally {
        clearTimeout(timer);
        if (browser && browser.exitCode === null) { const exit = new Promise(resolve => browser.once('exit', resolve)); process.kill(-browser.pid, 'SIGTERM'); await exit; }
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}
