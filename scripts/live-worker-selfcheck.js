#!/usr/bin/env node
// Run the real Worker constructors and generated prefixes with a local Blob/Worker harness.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const source = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const stability = source('src/core/live-stability.js');
const vaft = source('src/core/vaft.js');
const header = source('src/platform/userscript/header.js');
function extract(name) {
    const start = vaft.indexOf('function ' + name + '(');
    assert(start >= 0, name);
    let depth = 0;
    for (let i = vaft.indexOf('{', start); i < vaft.length; i++) {
        if (vaft[i] === '{') depth++;
        if (vaft[i] === '}' && --depth === 0) return vaft.slice(start, i + 1);
    }
    throw new Error('Unclosed function ' + name);
}
const playlistUrl = 'https://video-weaver.arn03.hls.ttvnw.net/live.m3u8';
const segmentUrl = 'https://video-weaver.arn03.hls.ttvnw.net/seg.ts';
const text = '#EXTM3U\n#EXT-X-TWITCH-LIVE-SEQUENCE:1\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.000,live\n' + segmentUrl + '\n#EXT-X-TWITCH-PREFETCH:https://video-weaver.arn03.hls.ttvnw.net/next.ts\n';
async function check(userscript, stable, adblock, enabled = true, probe = { source: '/* original prologue */\n"custom directive";\n"use strict";', strict: true }) {
    const blobs = new Map();
    let id = 0, requests = 0;
    class ScriptBlob extends Blob {
        constructor(parts, options) { super(parts, options); this.source = parts.map(p => String(p)).join(''); }
    }
    class LocalURL extends URL {}
    LocalURL.createObjectURL = blob => { const url = 'blob:https://www.twitch.tv/' + (++id); blobs.set(url, blob.source); return url; };
    LocalURL.revokeObjectURL = url => blobs.delete(url);
    class XHR {
        open(method, url) { this.url = url; }
        overrideMimeType() {}
        send() { this.responseText = blobs.get(this.url) || ''; }
    }
    class NativeWorker {
        constructor(url) { this.source = blobs.get(url); this.url = url; }
        addEventListener() {}
        postMessage(data) { this.deliver?.(data); }
        terminate() {}
    }
    Object.defineProperty(NativeWorker, 'toString', { value: () => 'function Worker() { [native code] }' });
    const rawFetch = async input => {
        requests++;
        const url = typeof input === 'string' ? input : input.url;
        return new Response(url === playlistUrl ? text : Uint8Array.from([1, 2]));
    };
    const ctx = vm.createContext({
        console: { log() {}, warn() {}, error() {} }, URL: LocalURL, Blob: ScriptBlob, XMLHttpRequest: XHR,
        Request, Response, Headers, TextDecoder, ReadableStream, AbortController, AbortSignal, DOMException, Uint8Array, atob,
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
        fetch: rawFetch, Worker: NativeWorker, __rteDiagnostics: probe.diagnostics, location: { href: 'https://www.twitch.tv/channel' },
        localStorage: { getItem: key => key === 'reyohoho_stable_live' ? String(stable) : key === 'reyohoho_enabled' ? String(enabled) : null },
        extensionEnabled: enabled, proxyRoute: '', liveRoute: '', workerRoutes: [], RUSSIA_ONLY_CHANNELS: [],
        getAuthToken: () => '', getHideAudioOnly: () => false
    });
    ctx.window = ctx;
    const native = ctx.Worker;
    if (userscript) {
        const start = header.indexOf('    const originalWorker = window.Worker;');
        const end = header.indexOf('    // ============================================\n    // INTERCEPT NOTIFICATION', start);
        vm.runInContext(header.slice(start, end), ctx);
    }
    const beforeStable = ctx.Worker, beforeFetch = ctx.fetch;
    let activeChannel = 'channel';
    ctx.__reyohohoPlayerRecovery = { channelKey: () => activeChannel };
    let now = Date.now();
    ctx.Date = class extends Date { static now() { return now; } };
    vm.runInContext(stability, ctx);
    if (!stable || !enabled) {
        assert.strictEqual(ctx.Worker, beforeStable, 'disabled does not patch Worker');
        assert.strictEqual(ctx.fetch, beforeFetch, 'disabled does not patch fetch');
    }
    const afterStable = ctx.Worker;
    vm.runInContext(stability, ctx);
    assert.strictEqual(ctx.Worker, afterStable, 'idempotent page install');
    if (adblock) {
        const functions = ['getCleanWorker', 'getWorkersForReinsert', 'reinsertWorkers', 'isValidWorker', 'getWasmWorkerJs', 'hookWindowWorker'];
        vm.runInContext(`
            const workerStringConflicts = ['twitch', 'isVariantA'];
            const workerStringReinsert = ['isVariantA', 'besuper/', '\\$' + '{patch_url}'];
            let originalRevokeObjectURL, injectedBlobUrl = null;
            const twitchWorkers = [], playerBufferState = {};
            const maskAsNative = (fn) => fn;
            const updateAdblockBanner = () => {}, doTwitchPlayerTask = () => {};
            let ReloadPlayerAfterAd = false, ReloadCooldownSeconds = 8, DisableReloadCap = false,
                EarlyReloadPollThreshold = 3, PinBackupPlayerType = null, PreferLowQualityBackup = false,
                FastAutoplayFirstTry = false, BackupSwapFirst = false, DisableAdSpoofing = false,
                SoftReloadNoStrip = false, ForceAccessTokenPlayerType = '', GQLDeviceID = '',
                AuthorizationHeader = '', ClientIntegrityHeader = '', ClientVersion = '', ClientSession = '';
            function declareOptions(scope) {
                scope.AdSegmentCache = new Set();
                scope.StreamInfosByUrl = { 'https://video-weaver.arn03.hls.ttvnw.net/live.m3u8': {} };
                scope.StreamInfos = {};
            }
            function processM3U8(url, text) { return text; }
            ${extract('sequenceM3U8')}
            function hasAdTags() {} function getMatchedAdSignifiers() {} function notifyAdComplete() {}
            function stripAdSegments() {} function videoCodecFamily() {} function getStreamUrlForResolution() {}
            ${extract('createMediaSequencer')}
            function getAccessToken() {} function gqlRequest() {}
            function parseAttributes() {} function getServerTimeFromM3u8() {} function replaceServerTimeInM3u8() {}
            function pruneStreamInfos() {} function createStreamInfo() {}
            ${extract('hookWorkerFetch')}
            ${functions.map(extract).join('\n')}
            if (getCleanWorker(window.Worker) !== window.Worker) throw new Error('Our Worker was removed by VAFT');
            hookWindowWorker();
        `, ctx);
    }
    const original = LocalURL.createObjectURL(new ScriptBlob([probe.source, '\nself.originalRan = true; self.strictKept = (function () { return this === undefined; })();']));
    const worker = new ctx.Worker(original);
    assert(worker instanceof native);
    assert(worker instanceof ctx.Worker, 'constructor/prototype semantics');
    new vm.Script(worker.source);
    const listeners = [];
    worker.deliver = data => {
        let stopped = false;
        for (const fn of listeners) {
            fn({ data, stopImmediatePropagation() { stopped = true; } });
            if (stopped) return;
        }
        assert.fail('control message reached the Twitch worker');
    };
    const workerCtx = vm.createContext({
        console: ctx.console, URL: LocalURL, Blob: ScriptBlob, XMLHttpRequest: XHR,
        Request, Response, Headers, TextDecoder, ReadableStream, AbortController, AbortSignal, DOMException, Uint8Array, atob,
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, fetch: rawFetch,
        Date: ctx.Date,
        addEventListener(name, fn) { if (name === 'message') listeners.push(fn); }, postMessage() {}
    });
    workerCtx.self = workerCtx;
    workerCtx.importScripts = url => {
        assert(blobs.has(url), 'only local fixture blobs can be imported');
        vm.runInContext(blobs.get(url), workerCtx);
    };
    vm.runInContext(worker.source, workerCtx);
    assert.strictEqual(workerCtx.originalRan, true, 'original Twitch worker runs');
    assert.strictEqual(workerCtx.strictKept, probe.strict, 'original worker directive prologue stays active');
    assert.strictEqual(workerCtx.__reyohohoStableLive === true, stable && enabled);
    const response = await workerCtx.fetch(playlistUrl);
    const result = await response.text();
    assert.strictEqual(result.includes('PREFETCH'), !(stable && enabled));
    if (adblock) {
        vm.runInContext(`AdSegmentCache.add(${JSON.stringify(segmentUrl)})`, workerCtx);
        const sequencer = workerCtx.StreamInfosByUrl[playlistUrl].ReyohohoSequencer;
        const jump = sequencer.rewrite(playlistUrl, 'backup', text.replace('MEDIA-SEQUENCE:1', 'MEDIA-SEQUENCE:9000'), true);
        assert(jump.includes('#EXT-X-MEDIA-SEQUENCE:' + (stable && enabled ? 2 : 3) + '\n'), 'removed hints do not reserve phantom sequence numbers');
        const before = requests;
        const blank = await workerCtx.fetch(segmentUrl);
        assert.strictEqual(requests, before, 'synthetic VAFT response never reaches stable fetch');
        assert.strictEqual(blank.status, 200);
        await blank.arrayBuffer();
    }
    if (stable && enabled) {
        ctx.__reyohohoPlayerRecovery.bypassStableLive();
        assert((await (await ctx.fetch(playlistUrl)).text()).includes('PREFETCH'));
        const fresh = new ctx.Worker(original);
        assert([...blobs.values()].some(s => s.includes('until: ' + (now + 45000))),
            'a replacement worker inherits the same deadline');
        fresh.terminate();
        assert((await (await workerCtx.fetch(playlistUrl)).text()).includes('PREFETCH'),
            'the current worker also suspends transforms');
        now += 45001;
        assert(!(await (await workerCtx.fetch(playlistUrl)).text()).includes('PREFETCH'),
            'stable mode resumes on its own');
        ctx.__reyohohoPlayerRecovery.bypassStableLive();
        activeChannel = 'other';
        const existing = new Set(blobs.keys());
        const other = new ctx.Worker(original);
        const bootstrap = [...blobs].find(([url, code]) => !existing.has(url) && code.includes('/* reyohoho-stable-live-worker */'));
        assert(bootstrap?.[1].includes('until: 0'), 'a newly created worker starts on the new channel without a bypass');
        assert(!(await (await ctx.fetch(playlistUrl)).text()).includes('PREFETCH'), 'navigation clears the page bypass');
        assert(!(await (await workerCtx.fetch(playlistUrl)).text()).includes('PREFETCH'), 'navigation also resets existing workers');
        other.terminate();
    }
    worker.terminate();
}
const watchdog = setTimeout(() => { console.error('Unfinished worker selfcheck'); process.exit(1); }, 10000);
(async () => {
    for (const userscript of [false, true]) {
        for (const stable of [false, true]) {
            for (const adblock of [false, true]) await check(userscript, stable, adblock);
        }
    }
    await check(false, true, false, false);
    for (const diagnostics of [{}, { record: 1 }, { record() { throw Error('foreign telemetry hook'); } }]) {
        await check(false, true, false, true, { source: '"use strict";', strict: true, diagnostics });
    }
    for (const probe of [
        { source: '// heading\n"use strict"\n', strict: true },
        { source: '"use strict" /* comment\n */ !function () {}();', strict: true },
        { source: '#!/worker\n"use strict";', strict: true },
        { source: '"use strict" + "not a directive";', strict: false },
        { source: '"use strict"\n["trim"]();', strict: false },
        { source: '/* no directives */', strict: false }
    ]) {
        await check(false, true, false, true, probe);
        await check(true, true, false, true, probe);
    }
    console.log('live-worker-selfcheck: ok');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(watchdog));
