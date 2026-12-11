#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics.js'), 'utf8');
const hooks = fs.readFileSync(path.join(__dirname, '../src/core/diagnostics-page.js'), 'utf8');
const content = fs.readFileSync(path.join(__dirname, '../src/content.js'), 'utf8');
const publishProxyCheck = content.slice(content.indexOf('    function publishProxyCheck() {'), content.indexOf('    // Get proxy status from background'));
const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {} };

function fixture({ main = true, playing = true, frozenWorker = false } = {}) {
    let now = 0, frames = playing ? 100 : 0;
    const events = [], intervals = [], windowListeners = new Map(), documentListeners = new Map(), videoListeners = new Map();
    const video = { tagName: 'VIDEO', currentTime: playing ? 10 : 0, readyState: playing ? 4 : 0, networkState: 1,
        paused: false, seeking: false, ended: false, muted: false, playbackRate: 1, videoWidth: 1920, videoHeight: 1080, error: null,
        buffered: { length: 0 }, seekable: { length: 0 },
        getVideoPlaybackQuality: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }),
        addEventListener(type, fn) { videoListeners.set(type, fn); } };
    const document = { hidden: false,
        querySelector(selector) {
            if (selector.includes('video-player')) return main ? video : null;
            if (selector.startsWith('video:not')) return video;
            return null;
        }, addEventListener(type, fn) { documentListeners.set(type, fn); } };
    const ctx = vm.createContext({ console: { ...quiet }, URL, AbortSignal, crypto: require('node:crypto').webcrypto, performance: { now: () => now },
        location: { pathname: main ? '/fixture' : '/annual-recap' }, document, navigator: { onLine: true },
        window: { Worker: class { constructor() { this.listeners = new Map(); if (frozenWorker) Object.freeze(this); } addEventListener(type, fn) { this.listeners.set(type, fn); } },
            addEventListener(type, fn) { windowListeners.set(type, fn); },
            dispatchEvent(event) {
                if (event.type === 'rte-diagnostic') events.push(JSON.parse(event.detail));
                else windowListeners.get(event.type)?.(event);
            } },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
        addEventListener() {}, setInterval(fn, ms) { intervals.push({ fn, ms }); } });
    vm.runInContext(core + '\n' + hooks + '\ninstallDiagnosticHooks("main", false);', ctx);
    windowListeners.get('rte-diagnostics-ready')();
    return { ctx, events, video, document, setFrames(n) { frames = n; },
        tick() { now += 5000; intervals.find(i => i.ms === 5000).fn(); },
        play(target = video) { documentListeners.get('playing')({ target }); },
        fire(type) { videoListeners.get(type)?.(); },
        proxyCheck(extra = {}) { windowListeners.get('rte-proxy-check')({ detail: JSON.stringify({
            attempt: '00000000-0000-4000-8000-000000000001', at: Date.now(), status: 'active',
            observe: true, failed: 1, changed: true, ...extra
        }) }); } };
}
function count(f, type) { return f.events.filter(e => e.type === type).length; }

(async () => {
    const loop = fixture({ main: false });
    for (const [time, frames] of [[0.9694, 54], [0.7147, 176], [0.4581, 294], [0.4581, 410], [0.4581, 530]]) {
        loop.video.currentTime = time; loop.setFrames(frames); loop.tick();
    }
    assert.equal(count(loop, 'video.freeze'), 0, 'recap loops and frame progress are not freezes');
    loop.play();
    assert.equal(count(loop, 'video.start'), 0, 'auxiliary animations do not supply primary-player startup metrics');

    const stall = fixture();
    for (let i = 0; i < 4; i++) stall.tick();
    assert.equal(count(stall, 'video.freeze'), 1, 'a started player with no time/frame progress still freezes');
    assert.equal(count(stall, 'video.startup-stall'), 0);
    stall.video.currentTime++; stall.setFrames(101); stall.tick();
    assert.equal(count(stall, 'video.recovered'), 1);
    stall.video.currentTime = 0; stall.setFrames(0); stall.tick();
    assert.equal(count(stall, 'video.freeze'), 1, 'timeline reset does not itself count as a stall');
    stall.fire('loadstart');
    stall.video.readyState = 0;
    for (let i = 0; i < 3; i++) stall.tick();
    assert.equal(count(stall, 'video.startup-stall'), 1, 'a new media source resets playback history');

    const pausedStall = fixture();
    for (let i = 0; i < 4; i++) pausedStall.tick();
    pausedStall.video.paused = true; pausedStall.tick();
    assert.equal(count(pausedStall, 'video.recovered'), 0, 'pausing a frozen video is not successful recovery');

    const resetStall = fixture();
    for (let i = 0; i < 4; i++) resetStall.tick();
    resetStall.video.currentTime = 0; resetStall.video.readyState = 0; resetStall.setFrames(0); resetStall.tick();
    assert.equal(count(resetStall, 'video.recovered'), 0, 'resetting a frozen source to time zero is not recovery');

    const startup = fixture({ playing: false });
    for (let i = 0; i < 4; i++) startup.tick();
    assert.equal(count(startup, 'video.startup-stall'), 1);
    assert.equal(count(startup, 'video.freeze'), 0);
    startup.play({ tagName: 'VIDEO' });
    assert.equal(count(startup, 'video.start'), 0, 'unrelated video playing events are ignored');
    startup.video.readyState = 4; startup.video.currentTime = 1; startup.setFrames(24); startup.play(); startup.tick();
    assert.equal(count(startup, 'video.start'), 1);
    assert.equal(count(startup, 'video.recovered'), 1);
    startup.video.seekable = { length: 1, end: () => 2 ** 30 };
    startup.tick();
    assert.equal(startup.events.filter(e => e.type === 'video.sample').at(-1).data.liveDelay, null, 'MSE sentinel is not years of live delay');

    for (const suppress of ['paused', 'seeking', 'ended', 'hidden', 'offline', 'rewind', 'restart']) {
        const f = fixture(); f.tick();
        if (suppress === 'hidden') f.document.hidden = true;
        else if (suppress === 'offline') f.ctx.navigator.onLine = false;
        else if (suppress === 'rewind' || suppress === 'restart') {
            const query = f.document.querySelector.bind(f.document);
            f.document.querySelector = selector => selector.startsWith(suppress === 'rewind' ? '.rte-lr-vod-video' : '.rte-restart-player-button') ? {} : query(selector);
        } else f.video[suppress] = true;
        for (let i = 0; i < 3; i++) f.tick();
        assert.equal(count(f, 'video.freeze'), 0, suppress + ' suppresses freeze detection');
    }

    const switched = fixture(); switched.proxyCheck();
    assert.equal(count(switched, 'proxy.playback'), 0, 'applied rules alone do not prove playback');
    for (let i = 0; i < 3; i++) { switched.video.currentTime++; switched.setFrames(101 + i); switched.tick(); }
    assert.equal(count(switched, 'proxy.playback'), 1);
    assert.equal(switched.events.find(e => e.type === 'proxy.playback').data.outcome, 'progress');
    switched.proxyCheck(); switched.tick();
    assert.equal(count(switched, 'proxy.route'), 1, 'polling the same check cannot restart observation');
    const neverStarted = fixture({ playing: false }); neverStarted.proxyCheck();
    for (let i = 0; i < 11; i++) neverStarted.tick();
    assert.equal(count(neverStarted, 'proxy.playback-error'), 1, 'visible unpaused playback without progress remains a real problem');
    for (const blocker of ['paused', 'hidden', 'offline', 'seeking']) {
        const f = fixture(); f.proxyCheck();
        if (blocker === 'hidden') f.document.hidden = true;
        else if (blocker === 'offline') f.ctx.navigator.onLine = false;
        else f.video[blocker] = true;
        for (let i = 0; i < 13; i++) f.tick();
        assert.equal(count(f, 'proxy.playback-error'), 0, blocker + ' is not a failed proxy switch');
        assert.equal(f.events.find(e => e.type === 'proxy.playback').data.outcome, 'unobserved');
    }
    const intermittent = fixture(); intermittent.proxyCheck();
    for (let i = 0; i < 12; i++) {
        if (i % 2) { intermittent.video.currentTime++; intermittent.setFrames(101 + i); }
        intermittent.tick();
    }
    assert.equal(count(intermittent, 'proxy.playback-error'), 0, 'intermittent actual progress cannot be called no progress');
    const clockOnly = fixture(); clockOnly.proxyCheck();
    for (let i = 0; i < 12; i++) { clockOnly.video.currentTime++; clockOnly.tick(); }
    assert(!clockOnly.events.some(e => e.type === 'proxy.playback' && e.data.outcome === 'progress'), 'video-frame counters must advance, not only currentTime');
    assert.equal(count(clockOnly, 'proxy.playback-error'), 1, 'an advancing clock without video frames is still failed playback');
    const audio = fixture(); audio.proxyCheck(); audio.video.videoWidth = 0; audio.video.videoHeight = 0;
    for (let i = 0; i < 3; i++) { audio.video.currentTime++; audio.tick(); }
    assert.equal(audio.events.find(e => e.type === 'proxy.playback').data.outcome, 'progress', 'audio-only playback does not need video frames');
    const unknownFrames = fixture(); unknownFrames.proxyCheck();
    unknownFrames.video.getVideoPlaybackQuality = () => { throw Error('foreign frame-counter hook'); };
    for (let i = 0; i < 3; i++) { unknownFrames.video.currentTime++; unknownFrames.tick(); }
    assert.equal(count(unknownFrames, 'diagnostics.observation-error'), 0, 'optional frame-counter failures cannot stop video sampling');
    assert.equal(unknownFrames.events.find(e => e.type === 'proxy.playback')?.data.outcome, 'progress', 'unavailable frame counters fall back to observed time progress');
    for (const kind of ['buffered', 'seekable']) {
        const ranges = fixture();
        let reads = 0;
        Object.defineProperty(ranges.video, kind, { get() {
            const present = ++reads === 1;
            return { length: present ? 1 : 0, start: () => 0, end(index) {
                assert(present && index === 0, 'a later empty TimeRanges snapshot cannot supply an index');
                return 15;
            } };
        } });
        ranges.tick();
        assert.equal(count(ranges, 'diagnostics.observation-error'), 0, kind + ' is captured once during a source reset');
        assert.equal(reads, 1, kind + ' must use one TimeRanges snapshot');
        const sample = ranges.events.find(e => e.type === 'video.sample').data;
        assert.equal(sample[kind === 'buffered' ? 'ahead' : 'liveDelay'], 5);
    }
    for (const kind of ['buffered', 'seekable']) {
        const unavailable = fixture();
        unavailable.video[kind] = { length: 1, start() { throw Error('transient range'); }, end() { throw Error('transient range'); } };
        unavailable.tick();
        assert.equal(count(unavailable, 'diagnostics.observation-error'), 0, kind + ' failure cannot stop video diagnostics');
        const sample = unavailable.events.find(e => e.type === 'video.sample').data;
        assert.equal(sample[kind === 'buffered' ? 'ahead' : 'liveDelay'], kind === 'buffered' ? 0 : null);
    }
    const navigation = fixture(); navigation.proxyCheck(); navigation.ctx.location.pathname = '/other'; navigation.tick();
    assert.equal(navigation.events.find(e => e.type === 'proxy.playback').data.reason, 'navigation');
    for (const check of [null, { status: 'checking' }, { status: 'disabled', observe: false }, { status: 'active', observe: false }]) {
        const disabled = fixture({ playing: false }); disabled.proxyCheck();
        disabled.ctx.proxyStatus = { status: 'disabled', check };
        vm.runInContext(publishProxyCheck + '\npublishProxyCheck();', disabled.ctx);
        assert.equal(disabled.events.find(e => e.type === 'proxy.playback').data.reason, 'disabled', 'disabling cancels observation even when the latest background check is pending or not observed');
        for (let i = 0; i < 12; i++) disabled.tick();
        assert.equal(count(disabled, 'proxy.playback-error'), 0, 'disabled routes cannot become failed playback attempts');
    }
    const healthyCheck = fixture(); healthyCheck.proxyCheck({ observe: false }); healthyCheck.tick();
    assert.equal(count(healthyCheck, 'proxy.route'), 0, 'ordinary healthy checks do not generate full-retention playback reports');

    function worker(fetch) {
        const events = [];
        const ctx = vm.createContext({ console: { ...quiet }, URL, fetch, queueMicrotask, performance: { now: () => 0 },
            addEventListener() {}, setInterval() {}, postMessage(message) { events.push(message.event); } });
        vm.runInContext(loop.ctx.__rteDiagnosticWorkerSource, ctx);
        return { ctx, events };
    }
    const settle = () => new Promise(setImmediate);
    const observedWorker = new loop.ctx.window.Worker('blob:https://www.twitch.tv/fixture');
    observedWorker.__rteWorkerHooks = { vaft: 'injected', stable: 'injected' };
    observedWorker.listeners.get('error')({ message: 'fixture worker failure', filename: 'blob:fixture', lineno: 1 });
    const workerError = loop.events.find(e => e.type === 'worker.error');
    assert.equal(workerError.data.hooks.vaft, 'injected');
    assert.equal(workerError.data.workerId, observedWorker.__rteWorkerId);
    const untouched = new loop.ctx.window.Worker('blob:https://www.twitch.tv/foreign');
    untouched.listeners.get('error')({ message: 'foreign worker failure' });
    assert.equal(Object.keys(loop.events.filter(e => e.type === 'worker.error').at(-1).data.hooks).length, 0,
        'unmodified workers are not attributed to our VAFT or Stable Live');
    const frozen = fixture({ frozenWorker: true });
    assert.doesNotThrow(() => new frozen.ctx.window.Worker('blob:https://www.twitch.tv/frozen'), 'metadata cannot break a frozen foreign Worker');
    const isolated = worker(() => Promise.resolve({ ok: true }));
    const flooded = fixture();
    const noisyWorker = new flooded.ctx.window.Worker('blob:https://www.twitch.tv/noisy');
    for (let i = 0; i < 260; i++) noisyWorker.listeners.get('message')({ data: {
        key: 'rte-diagnostic', event: { source: 'worker', type: 'network.error', data: { status: 503 } }
    } });
    assert(flooded.events.length < 260, 'normal traffic remains bounded');
    for (const type of ['recovery.reload', 'recovery.progress', 'recovery.unconfirmed', 'video.recovered']) {
        flooded.ctx.__rteDiagnostics.record(type, { attempt: 1 });
        assert.equal(count(flooded, type), 1, 'network floods cannot consume the recovery budget');
    }
    for (let i = 0; i < 100; i++) flooded.ctx.__rteDiagnostics.record('recovery.reload', { attempt: i });
    assert(count(flooded, 'recovery.reload') <= 32, 'the critical lane is bounded too');
    assert.equal(isolated.ctx.createDiagnosticRecorder, undefined, 'worker observer does not expose global function bindings');
    for (const type of ['opaque', 'opaqueredirect']) {
        const promise = Promise.resolve({ type, status: 0, ok: false });
        const w = worker(() => promise);
        assert.equal(w.ctx.fetch('https://cdn.ttvnw.net/connect', { mode: 'no-cors' }), promise, 'original promise identity is preserved');
        await settle();
        assert.equal(count(w, 'network.error'), 0);
        assert.equal(count(w, 'network.opaque'), 1);
        assert.equal(w.events[0].data.responseType, type);
        assert.equal(w.events[0].data.mode, 'no-cors');
    }
    for (const error of [undefined, null, 'Bearer fixture-secret', new TypeError('CDN unreachable')]) {
        const promise = Promise.reject(error), w = worker(() => promise);
        assert.equal(w.ctx.fetch(new URL('https://cdn.ttvnw.net/segment.ts?token=fixture-secret')), promise);
        await promise.catch(() => {}); await settle();
        assert.equal(count(w, 'network.error'), 1, 'primitive/null rejection still has diagnostic evidence');
        assert.equal(typeof w.events[0].data.error, 'string');
        assert(!JSON.stringify(w.events).includes('fixture-secret'), 'new reason metadata is sanitized');
    }
    const http = worker(() => Promise.resolve({ type: 'cors', status: 503, ok: false }));
    await http.ctx.fetch('https://cdn.ttvnw.net/segment.ts'); await settle();
    assert.equal(count(http, 'network.error'), 1, 'real HTTP failures remain errors');
    const thrown = new TypeError('sync failure'), sync = worker(() => { throw thrown; });
    assert.throws(() => sync.ctx.fetch('https://cdn.ttvnw.net/segment.ts'), error => error === thrown);
    await settle();
    assert.equal(count(sync, 'network.error'), 1);
    const controller = new AbortController(); controller.abort();
    const aborted = worker(() => Promise.reject(undefined));
    await aborted.ctx.fetch('https://cdn.ttvnw.net/segment.ts', { signal: controller.signal }).catch(() => {}); await settle();
    assert.equal(aborted.events[0].data.aborted, true);
    assert.equal(aborted.events[0].data.error, 'AbortError');
    const intentional = new AbortController(); intentional.abort('rte-proxy-selected');
    const cancelledProbe = worker(() => Promise.reject(new TypeError('cancelled probe')));
    await cancelledProbe.ctx.fetch('https://proxy4.rte.net.ru/proxy/status', { signal: intentional.signal }).catch(() => {}); await settle();
    assert.equal(count(cancelledProbe, 'network.error'), 0, 'intentional spare-probe cancellation is not a network failure');
    const ordinaryCancel = new AbortController(); ordinaryCancel.abort('user-cancelled');
    const realAbort = worker(() => Promise.reject(new TypeError('actual abort')));
    await realAbort.ctx.fetch('https://cdn.ttvnw.net/segment.ts', { signal: ordinaryCancel.signal }).catch(() => {}); await settle();
    assert.equal(count(realAbort, 'network.error'), 1, 'other abort reasons are not blanket-suppressed');
    console.log('diagnostics-playback-selfcheck: ok (loops, real/startup stalls, primary video, opaque/rejected fetch)');
})().catch(error => { console.error(error); process.exitCode = 1; });
