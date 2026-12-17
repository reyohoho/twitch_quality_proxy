#!/usr/bin/env node
// Exercise the shipping MAIN-world recovery module and its maintained VAFT bridge.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = read('src/core/player-recovery.js');
const vaftSource = read('src/core/vaft.js');
const syncSource = read('scripts/sync-vaft.js');
const sync = vm.createContext({ require, __dirname, console });
vm.runInContext(syncSource.slice(0, syncSource.indexOf('async function main()')), sync);
const bridge = vm.runInContext('PLAYER_RECOVERY_BRIDGE', sync);

function extractFunction(code, name) {
    const start = code.indexOf('function ' + name + '(');
    assert(start >= 0, name);
    let depth = 0;
    for (let i = code.indexOf('{', start); i < code.length; i++) {
        if (code[i] === '{') depth++;
        else if (code[i] === '}' && --depth === 0) return (code.slice(start - 6, start) === 'async ' ? 'async ' : '') + code.slice(start, i + 1);
    }
    throw new Error('Unclosed function ' + name);
}
class Events {
    constructor() { this.listeners = new Map(); }
    addEventListener(name, callback) {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name).add(callback);
    }
    removeEventListener(name, callback) { this.listeners.get(name)?.delete(callback); }
    emit(name, target = this, extra = {}) {
        for (const callback of [...(this.listeners.get(name) || [])]) callback({ type: name, target, ...extra });
    }
}
function harness(options = {}) {
    let now = 1700000000000, timerId = 0, root, offline = false;
    const timers = new Map(), reloads = [], messages = [], warnings = [], diagnosticEvents = [];
    const rte = { vod: null, busy: false };
    const container = {
        querySelector(selector) {
            if (selector === '.rte-lr-vod-video') return rte.vod;
            if (selector === '.rte-restart-player-button[aria-busy="true"]') return rte.busy ? {} : null;
            return null;
        }
    };
    const saved = new Map(Object.entries({ reyohoho_stall_verbose: 'false', reyohoho_stable_live: 'true', ...options.settings }));
    const video = Object.assign(new Events(), {
        currentTime: 100, paused: false, ended: false, readyState: 2, muted: false, videoWidth: 1920, videoHeight: 1080,
        volume: 0.7, isConnected: true, tagName: 'VIDEO', end: 100.5, bufferCount: 1,
        seekable: { length: 0 }, closest: () => container
    });
    video.buffered = { get length() { return video.bufferCount; }, start: () => video.currentTime - 1, end: () => video.end };
    const player = {
        core: { state: { quality: { group: 'chunked' }, volume: 0.7 } },
        getHTMLVideoElement: () => video,
        getBufferDuration: () => Math.max(0, video.end - video.currentTime),
        getQuality: () => ({ group: 'chunked' }),
        getVolume: () => video.volume,
        isAutoQualityMode: () => false,
        isPaused: () => video.paused,
        getState: () => options.idle ? 'Idle' : 'Playing',
        pause() { video.paused = true; video.emit('pause'); },
        play() { video.paused = false; video.emit('play'); return Promise.resolve(); }
    };
    const state = {
        props: { content: { type: 'live' } },
        setInitialPlaybackSettings() {},
        setSrc(value) {
            const controller = ctx.__reyohohoPlayerRecovery;
            assert.strictEqual(controller.lastReloadAt, now, 'timestamp precedes native setSrc');
            reloads.push({ time: now, ...value });
            if (options.onReload) options.onReload({ video, player, state });
        }
    };
    function makeRoot(kind = 'named') {
        const owner = kind === 'structural' ? player : { setPlayerActive() {}, props: { mediaPlayerInstance: player } };
        const fiber = { stateNode: owner, sibling: { stateNode: state } };
        return kind === 'legacy' ? { _reactRootContainer: { _internalRoot: { current: fiber } } }
            : { '__reactContainer$test': kind === 'container-current' ? { current: fiber } : fiber };
    }
    root = makeRoot(options.lookup);
    const document = Object.assign(new Events(), {
        hidden: false, pictureInPictureElement: null,
        querySelector(selector) {
            if (selector === '#root') return root;
            return container.querySelector(selector) || (offline && selector.includes('offline') ? {} : null);
        }
    });
    const localStorage = {
        getItem: key => saved.get(key) ?? null,
        setItem: (key, value) => saved.set(key, String(value))
    };
    const schedule = (fn, delay, interval = 0) => {
        const id = ++timerId;
        timers.set(id, { fn, at: now + delay, interval });
        return id;
    };
    const ctx = vm.createContext({
        __rteDiagnostics: { record(type, data) { diagnosticEvents.push({ type, data }); } },
        console: { log() {}, warn: (...args) => warnings.push(args) }, document, localStorage,
        getComputedStyle: element => ({ visibility: element.visibility || 'visible' }),
        navigator: { onLine: true }, URLSearchParams,
        location: { pathname: '/channel', hostname: 'www.twitch.tv', ...options.location },
        frameElement: options.nested ? {} : null,
        Date: { now: () => now },
        setTimeout: (fn, delay) => schedule(fn, delay), clearTimeout: id => timers.delete(id),
        setInterval: (fn, delay) => schedule(fn, delay, delay), clearInterval: id => timers.delete(id)
    });
    ctx.window = ctx;
    vm.runInContext(source, ctx);
    function advance(ms) {
        const end = now + ms;
        while (true) {
            let earliest;
            for (const entry of timers) {
                if (entry[1].at <= end && (!earliest || entry[1].at < earliest[1].at)) earliest = entry;
            }
            if (!earliest) break;
            const [id, timer] = earliest;
            now = timer.at;
            if (timer.interval) timer.at += timer.interval;
            else timers.delete(id);
            timer.fn();
            assert.deepStrictEqual(warnings, [], 'observation must not silently fail');
        }
        now = end;
    }
    function normally(seconds = 2) {
        for (let i = 0; i < seconds; i++) {
            video.currentTime += 1;
            video.end = video.currentTime + 0.5;
            advance(1000);
        }
    }
    function rewind(visible = true) {
        rte.vod = {
            isConnected: true, visible, visibility: 'visible',
            getClientRects() { return this.visible ? [{}] : []; }
        };
    }
    function attachVaft() {
        ctx.playerBufferState = { inAdBreak: false, userPauseIntent: false, weJustPaused: 0, lastReloadAt: 0 };
        ctx.getPlayerAndState = () => ({ player, state });
        ctx.isActivelyStrippingAds = false;
        vm.runInContext(bridge, ctx);
        Object.assign(ctx, {
            localStorageHookFailed: false, iosSoftReload: false, RecoverFromSilentMute: false,
            getPlayerVideoElement: () => video,
            postTwitchWorkerMessage: message => messages.push(message)
        });
        vm.runInContext(extractFunction(vaftSource, 'doTwitchPlayerTask'), ctx);
        const monitor = extractFunction(vaftSource, 'monitorPlayerBuffering');
        vm.runInContext(monitor.slice(0, monitor.indexOf('        if (playerForMonitoringBuffering) {')) + '\n}', ctx);
        ctx.monitorPlayerBuffering();
    }
    return {
        ctx, video, player, state, saved, reloads, timers, messages, advance, normally, attachVaft, rte, rewind, diagnosticEvents,
        offline(value) { offline = value; },
        root(value) { root = value; }, makeRoot,
        now: () => now
    };
}

// The old player accepts play() while its replacement is still coming up paused.
function stalledStartup(delay = 0, readyState = 1) {
    const h = harness();
    h.attachVaft();
    Object.assign(h.video, { currentTime: 0, end: 0, readyState: 1, videoWidth: 0, videoHeight: 0 });
    h.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 0 });
    let bypass = 0, resumes = 0;
    h.ctx.__reyohohoPlayerRecovery.bypassStableLive = () => { bypass++; };
    h.advance(19000);
    assert.strictEqual(h.reloads.length, 1);
    h.advance(delay);
    const next = Object.assign(new Events(), h.video, { listeners: new Map(), paused: true, readyState });
    const current = { ...h.player, getHTMLVideoElement: () => next, play() { resumes++; } };
    h.ctx.__reyohohoPlayerRecovery.vaft.getPlayerAndState = () => ({ player: current, state: h.state });
    return { h, next, bypass, resumes: () => resumes };
}
for (const ready of [1, 2, 3]) for (const delay of [999, 1001, 1999, 2001, 7999, 8001]) {
    const { h, resumes } = stalledStartup(delay, ready);
    h.advance(10000);
    assert.equal(resumes(), delay < 8000 ? 1 : 0, 'replacement after ' + delay + 'ms, readyState ' + ready);
}
{
    const h = harness({ location: { hostname: 'player.twitch.tv', pathname: '/', search: '?channel=Alpha' } });
    const recovery = h.ctx.__reyohohoPlayerRecovery;
    h.normally();
    assert.equal(recovery.channelKey(), 'alpha');
    let cleared = false;
    recovery.resetStableLive = () => { cleared = true; };
    h.ctx.location.search = '?channel=beta';
    h.advance(1000);
    assert(cleared, 'standalone player navigation resets the bypass');
}
{
    // Twitch can rebuild its media source but keep the same HTMLVideoElement.
    const h = harness();
    h.normally(); h.advance(9000);
    Object.assign(h.video, { paused: true, readyState: 1, currentTime: 0, end: 0 });
    h.video.emit('pause'); h.video.emit('emptied'); h.video.emit('loadstart');
    h.advance(1999);
    assert(h.video.paused);
    h.advance(1);
    assert(!h.video.paused, 'allow the one retry on the same element after loadstart');
}
{
    const { h } = stalledStartup();
    let cleared = false;
    h.ctx.__reyohohoPlayerRecovery.resetStableLive = () => { cleared = true; };
    h.ctx.location.pathname = '/other';
    h.state.props.content.type = 'vod';
    h.advance(1000);
    assert(cleared, 'clear bypass on navigation even while live player is missing');
}
{
    const { h, resumes } = stalledStartup();
    const bridge = h.ctx.__reyohohoPlayerRecovery.vaft;
    const replacement = bridge.getPlayerAndState;
    bridge.getPlayerAndState = () => ({ player: h.player, state: h.state });
    h.player.pause();
    h.advance(3000);
    bridge.getPlayerAndState = replacement;
    h.advance(9000);
    assert.equal(resumes(), 1, 'a stale video cannot use up the replacement retry');
}
for (const vaft of [false, true]) for (const delay of [100, 1999, 2000, 2001]) {
    const h = harness();
    if (vaft) h.attachVaft();
    h.normally(); h.advance(9000); h.advance(delay);
    h.ctx.document.emit('pointerdown', h.video);
    h.player.pause();
    h.advance(30000);
    assert(h.video.paused, 'respect a manual pause even after the reload cooldown');
    assert.equal(h.reloads.length, 1, 'no second watchdog reset at ' + delay + 'ms');
    if (vaft) assert.equal(h.ctx.playerBufferState.userPauseIntent, true);
    h.player.play(); h.normally();
    if (vaft) assert.equal(h.ctx.playerBufferState.userPauseIntent, false);
}
const playButton = { tagName: 'BUTTON', closest: s => s.includes('player-play-pause-button') ? playButton : null };
for (const action of ['Enter', 'NumpadEnter', 'click', 'overlay', 'Space', 'KeyK', 'MediaPause']) {
    const { h, next, resumes } = stalledStartup();
    next.paused = false;
    h.advance(1100);
    if (action === 'overlay') h.ctx.document.emit('click', { matches: s => s.includes('player-overlay-click-handler') });
    else if (action === 'click') h.ctx.document.emit('click', playButton);
    else h.ctx.document.emit('keydown', playButton, { code: action });
    next.paused = true; next.emit('pause');
    h.advance(30000);
    assert.equal(resumes(), 0, action + ' must preserve a manual pause during startup');
    assert(h.ctx.playerBufferState.userPauseIntent);
}
for (const [name, type, target, code] of [
    ['chat', 'keydown', { isContentEditable: true }, 'Space'],
    ['text input', 'keydown', { tagName: 'INPUT' }, 'KeyK'],
    ['textarea', 'keydown', { tagName: 'TEXTAREA' }, 'Space'],
    ['settings', 'keydown', { tagName: 'BUTTON' }, 'Space'],
    ['volume', 'pointerdown', { tagName: 'INPUT', closest: s => s.includes('.video-player') ? {} : null }],
    ['settings', 'pointerdown', { tagName: 'BUTTON', closest: s => s.includes('.video-player') ? {} : null }]
]) {
    const { h, resumes } = stalledStartup();
    h.advance(1000);
    h.ctx.document.emit(type, target, { code });
    h.advance(9000);
    assert.equal(resumes(), 1, name + ' must not cancel recovery');
}
{
    const { h, next, resumes, bypass } = stalledStartup();
    h.advance(5000);
    assert.strictEqual(resumes(), 1, 'resume the current player after a teardown pause');
    assert.strictEqual(bypass, 1, 'retry a failed first frame without Stable Live transforms');
    assert(!h.diagnosticEvents.some(e => e.type === 'recovery.progress'));
    next.paused = false; next.readyState = 3;
    for (let n = 0; n < 3; n++) { next.currentTime++; h.advance(1000); }
    assert(h.diagnosticEvents.some(e => e.type === 'recovery.reload' && e.data.stableBypass));
    assert(h.diagnosticEvents.some(e => e.type === 'recovery.progress' && e.data.resumeAttempted));
    assert.strictEqual(h.reloads.length, 1);
}
for (const guard of ['input', 'keyboard', 'new-pause', 'rewind', 'restart', 'hidden', 'offline', 'disabled', 'navigation', 'vod', 'error', 'seek', 'ended', 'detached', 'never-ready']) {
    const { h, next, resumes } = stalledStartup();
    h.advance(1000);
    if (guard === 'input') h.ctx.document.emit('pointerdown', next);
    if (guard === 'keyboard') h.ctx.document.emit('keydown', next, { code: 'KeyK' });
    if (guard === 'new-pause') { next.paused = false; next.readyState = 3; next.emit('play'); next.paused = true; next.emit('pause'); }
    if (guard === 'rewind') h.rewind();
    if (guard === 'restart') h.rte.busy = true;
    if (guard === 'hidden') h.ctx.document.hidden = true;
    if (guard === 'offline') h.ctx.navigator.onLine = false;
    if (guard === 'disabled') h.saved.set('reyohoho_enabled', 'false');
    if (guard === 'navigation') h.ctx.location.pathname = '/other';
    if (guard === 'vod') h.state.props.content.type = 'vod';
    if (guard === 'error') next.error = { code: 3 };
    if (guard === 'seek') next.seeking = true;
    if (guard === 'ended') next.ended = true;
    if (guard === 'detached') next.isConnected = false;
    if (guard === 'never-ready') next.readyState = 0;
    h.advance(12000);
    assert.equal(resumes(), 0, guard + ' prevents automatic play');
}
{
    const { h, resumes } = stalledStartup();
    h.advance(61000);
    assert.strictEqual(resumes(), 1, 'no loop when play() does not help');
    assert.strictEqual(h.reloads.length, 1);
}

// A reload is an attempt, not evidence of successful playback.
{
    const h = harness(); h.normally();
    let frames = 100;
    h.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: frames });
    h.ctx.__reyohohoPlayerRecovery.noteReload('vaft');
    h.video.emit('playing'); h.advance(1000);
    assert(!h.diagnosticEvents.some(e => e.type === 'recovery.progress'), 'playing event without progress proves nothing');
    h.video.currentTime = 0; h.advance(1000);
    h.video.currentTime = 1; h.advance(1000);
    h.video.currentTime = 2; h.advance(1000);
    assert(!h.diagnosticEvents.some(e => e.type === 'recovery.progress'), 'time alone cannot prove video progress when frame counters are present');
    for (let i = 0; i < 2; i++) { frames++; h.normally(1); }
    const progress = h.diagnosticEvents.filter(e => e.type === 'recovery.progress');
    assert.strictEqual(progress.length, 1);
    assert.strictEqual(progress[0].data.attempt, 1);
    assert.strictEqual(progress[0].data.source, 'vaft');
    h.normally(3);
    assert.strictEqual(h.diagnosticEvents.filter(e => e.type === 'recovery.progress').length, 1, 'completion is emitted once');
}
for (const stop of ['navigation', 'disabled', 'rewind', 'pause', 'timeout', 'superseded']) {
    const h = harness(); h.normally(); h.video.end = h.video.currentTime + 100;
    h.ctx.__reyohohoPlayerRecovery.noteReload('watchdog');
    if (stop === 'navigation') h.ctx.location.pathname = '/different';
    if (stop === 'disabled') h.saved.set('reyohoho_enabled', 'false');
    if (stop === 'rewind') h.rewind();
    if (stop === 'pause') { h.advance(3000); h.video.paused = true; h.video.emit('pause'); }
    if (stop === 'superseded') h.ctx.__reyohohoPlayerRecovery.noteReload('vaft');
    h.advance(stop === 'timeout' ? 46000 : 1000);
    assert(!h.diagnosticEvents.some(e => e.type === 'recovery.progress'), stop + ' cannot masquerade as recovered');
    const unconfirmed = h.diagnosticEvents.find(e => e.type === 'recovery.unconfirmed');
    assert(unconfirmed, stop + ' ends the observation explicitly');
    assert.strictEqual(unconfirmed.data.attempt, 1);
}

// A native player reload clears stale pause intent before its teardown pause.
{
    const h = harness(); h.attachVaft(); h.normally();
    h.player.pause();
    h.ctx.__reyohohoPlayerRecovery.noteReload('vaft');
    h.advance(1000);
    assert(!h.diagnosticEvents.some(e => e.type === 'recovery.unconfirmed'), 'a reload cannot be cancelled by pre-reload pause intent');
    h.player.play(); h.normally(2);
    assert(h.diagnosticEvents.some(e => e.type === 'recovery.progress'), 'the actual reload result remains observable');
    h.advance(3000); h.player.pause();
    h.ctx.__reyohohoPlayerRecovery.noteReload('vaft');
    h.advance(3000); h.player.pause(); h.advance(1000);
    assert(h.diagnosticEvents.some(e => e.type === 'recovery.unconfirmed' && e.data.reason === 'external-control'), 'a new user pause after the teardown grace still cancels observation');
}

// Audio-only playback has a valid clock but never produces video frames.
{
    const h = harness(); h.normally();
    h.video.videoWidth = h.video.videoHeight = 0;
    h.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 0 });
    h.ctx.__reyohohoPlayerRecovery.noteReload('watchdog');
    h.normally(3);
    assert(h.diagnosticEvents.some(e => e.type === 'recovery.progress'), 'audio-only recovery does not require video frames');
}

// Optional diagnostic APIs cannot block native recovery.
{
    const h = harness(); h.normally();
    h.video.getVideoPlaybackQuality = () => { throw new Error('foreign frame-counter hook'); };
    h.advance(10000);
    assert.strictEqual(h.reloads.length, 1);
    h.normally(2);
    assert(h.diagnosticEvents.some(e => e.type === 'recovery.progress'));
}

// One shared installer; recovery is active only with master AND (VAFT OR Stable Live).
for (const enabled of [false, true]) for (const stable of [false, true]) for (const vaft of [false, true]) {
    const h = harness({ settings: {
        reyohoho_enabled: String(enabled), reyohoho_stable_live: String(stable), reyohoho_vaft_enabled: String(vaft)
    } });
    assert.strictEqual(!!h.ctx.__reyohohoPlayerRecovery, enabled);
    if (vaft && enabled) h.attachVaft();
    h.normally(); h.advance(9000);
    assert.strictEqual(h.reloads.length, enabled && (vaft || stable) ? 1 : 0);
    const count = h.timers.size;
    vm.runInContext(source, h.ctx);
    assert.strictEqual(h.timers.size, count, 'no duplicate timer');
}
for (const options of [
    { settings: { reyohoho_stall_watchdog: 'false' } }, { nested: true },
    { location: { pathname: '/channel/clip/abc' } }, { location: { hostname: 'clips.twitch.tv' } }
]) assert.strictEqual(harness(options).timers.size, 0);

for (const lookup of ['named', 'legacy', 'structural', 'container-current']) {
    const h = harness({ lookup });
    h.normally(); h.advance(8000);
    assert.strictEqual(h.reloads.length, 0, 'steady threshold not early');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 1);
    assert.strictEqual(h.reloads[0].isNewMediaPlayerInstance, true);
    assert.strictEqual(h.reloads[0].refreshAccessToken, true);
    assert.strictEqual(h.saved.get('video-quality'), '{"default":"chunked"}');
    assert.strictEqual(h.saved.get('volume'), '0.7');
    assert.strictEqual(h.saved.get('video-muted'), '{"default":false}', 'pre-mute state persisted');
    assert.strictEqual(h.video.muted, true);
    h.ctx.document.emit('canplay', { tagName: 'VIDEO' });
    assert.strictEqual(h.video.muted, true, 'unrelated ad video cannot restore main-player audio');
    h.ctx.document.emit('canplay', h.video);
    assert.strictEqual(h.video.muted, false);
}
{
    const h = harness();
    h.advance(18000); assert.strictEqual(h.reloads.length, 0, 'startup grace');
    h.advance(1000); assert.strictEqual(h.reloads.length, 1);
    h.advance(70000); assert.strictEqual(h.reloads.length, 1, 'at most one never-started recovery');
}
for (const code of [2, 3, 4]) {
    const h = harness(); h.normally();
    h.video.end = h.video.currentTime + 5;
    h.video.error = { code, message: 'fixture media failure' };
    h.video.paused = true; h.video.emit('pause');
    h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, 'fatal media error can recover despite stale buffer and automatic pause');
}
{
    const h = harness(); h.normally(); h.player.pause();
    h.video.error = { code: 4 }; h.video.end = h.video.currentTime + 5;
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 0, 'media errors do not override an existing user pause');
}
{
    const h = harness(); h.normally();
    h.video.error = { code: 1 }; h.video.end = h.video.currentTime + 5;
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 0, 'aborted media is not a fatal buffer override');
}
for (const guard of ['pause', 'hidden', 'offline', 'network', 'buffer', 'vod', 'ended', 'disabled', 'missing', 'disconnected']) {
    const h = harness(); h.normally();
    if (guard === 'pause') h.player.pause();
    if (guard === 'hidden') h.ctx.document.hidden = true;
    if (guard === 'offline') h.offline(true);
    if (guard === 'network') h.ctx.navigator.onLine = false;
    if (guard === 'buffer') h.video.end = h.video.currentTime + 3;
    if (guard === 'vod') h.state.props.content.type = 'vod';
    if (guard === 'ended') h.video.ended = true;
    if (guard === 'disabled') h.saved.set('reyohoho_enabled', 'false');
    if (guard === 'missing') h.root(null);
    if (guard === 'disconnected') h.video.isConnected = false;
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 0, guard + ' must not reload');
    if (guard === 'pause') {
        h.player.play(); h.advance(9000);
        assert.strictEqual(h.reloads.length, 1, 'user play clears pause intent');
    }
}
// All reload initiators share cooldown and backoff until playback actually advances.
{
    const h = harness(); h.attachVaft(); h.normally();
    h.video.end = h.video.currentTime + 100;
    h.video.muted = true;
    for (let attempt = 0; attempt < 3; attempt++) {
        h.ctx.doTwitchPlayerTask(false, true, 'early');
        assert.strictEqual(h.reloads.length, attempt + 1);
        for (const source of ['vaft', 'watchdog', 'worker']) {
            assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload(source), false, source + ' shares the last reload timestamp');
        }
        h.ctx.doTwitchPlayerTask(false, true, 'early');
        assert.strictEqual(h.reloads.length, attempt + 1, 'VAFT cannot immediately restart itself');
        if (attempt < 2) h.advance(15000);
    }
    h.advance(59000);
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), false, 'three unsuccessful attempts wait a minute');
    h.advance(1000);
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), true, 'backoff still permits later recovery');
    h.ctx.doTwitchPlayerTask(false, true, 'early');
    h.normally(25);
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), true, 'confirmed playback clears the longer backoff');
}
for (const outcome of ['clock-only', 'seeking', 'frames', 'audio-only', 'missing-frame-counter', 'late-progress']) {
    const h = harness(); h.normally(); h.video.end = h.video.currentTime + 100;
    let frames = 100;
    h.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: frames });
    const controller = h.ctx.__reyohohoPlayerRecovery;
    for (let attempt = 0; attempt < 3; attempt++) {
        controller.noteReload('vaft');
        h.advance(15000);
    }
    if (outcome === 'late-progress') h.advance(31000);
    if (outcome === 'audio-only') h.video.videoWidth = h.video.videoHeight = 0;
    if (outcome === 'missing-frame-counter') h.video.getVideoPlaybackQuality = () => { throw Error('unavailable'); };
    if (outcome === 'seeking') h.video.seeking = true;
    for (let i = 0; i < 3; i++) {
        if (outcome !== 'clock-only') frames++;
        h.normally(1);
    }
    assert.strictEqual(controller.canReload('vaft'), !['clock-only', 'seeking'].includes(outcome), outcome + ' resets backoff only on actual playback');
}
{
    const h = harness({ onReload({ video }) {
        video.currentTime = 0; video.end = 0; video.bufferCount = 0; video.readyState = 0;
        video.emit('loadstart');
    } });
    h.normally(); h.video.end = h.video.currentTime; h.video.bufferCount = 0; h.video.readyState = 0;
    h.advance(60 * 60 * 1000);
    assert(h.reloads.length <= 18, 'an unavailable previously-playing stream cannot restart 72 times per hour');
    assert(h.reloads.length > 6, 'backoff retries rather than permanently disabling recovery');
    assert(h.reloads.at(-1).time - h.reloads.at(-2).time >= 300000, 'consecutive failures reach a five-minute retry interval');
    assert(!h.diagnosticEvents.some(e => e.type === 'recovery.progress'), 'source resets do not count as playback');
    h.video.emit('loadstart'); h.advance(20000);
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), false, 'repeated source resets do not clear backoff');
    h.ctx.location.pathname = '/new-channel'; h.advance(19000);
    assert.strictEqual(h.reloads.at(-1).time, h.now(), 'navigation grants a fresh recovery attempt');
}
{
    const h = harness(); h.normally(40);
    assert.strictEqual(h.reloads.length, 0, 'thin healthy live-edge buffer is not a stall');
    h.advance(140000);
    assert.strictEqual(h.reloads.length, 4, 'consecutive unsuccessful recoveries are slowed by backoff');
}
{
    const h = harness({ idle: true });
    h.video.readyState = 0; h.video.bufferCount = 0;
    h.advance(70000);
    assert.strictEqual(h.reloads.length, 1, 'offline-like Idle player does not loop');
}
{
    const h = harness({ settings: { reyohoho_stall_hard: 'false', 'video-quality': '{"default":"auto"}' } });
    h.normally(); h.advance(9000);
    assert.strictEqual(h.reloads[0].isNewMediaPlayerInstance, false);
    assert.strictEqual(h.saved.get('video-quality'), '{"default":"auto"}', 'keep auto quality');
}
{
    const h = harness(); h.normally(); h.player.pause();
    // A replaced video/root must not inherit stale pause/freeze observation.
    h.root(null); h.advance(1000);
    h.video.paused = false;
    h.root(h.makeRoot()); h.normally(); h.advance(9000);
    assert.strictEqual(h.reloads.length, 1);
    h.ctx.location.pathname = '/other';
    h.advance(18000);
    assert.strictEqual(h.reloads.length, 1, 'new channel receives startup grace');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 2);
}
for (const mode of ['ad', 'stripping', 'reload']) {
    const h = harness(); h.attachVaft(); h.normally();
    if (mode === 'ad') h.ctx.playerBufferState.inAdBreak = true;
    if (mode === 'stripping') h.ctx.isActivelyStrippingAds = true;
    if (mode === 'reload') h.ctx.__reyohohoPlayerRecovery.noteReload('vaft');
    h.advance(18000);
    assert.strictEqual(h.reloads.length, 0, mode + ' settling');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 1);
}
{
    const h = harness(); h.attachVaft(); h.normally();
    h.ctx.playerBufferState.weJustPaused = h.now();
    h.player.pause(); h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, 'VAFT programmatic pause is not user intent');
}
{
    const h = harness(); h.attachVaft(); h.normally(); h.advance(9000);
    assert.strictEqual(h.ctx.playerBufferState.lastReloadAt, h.now(), 'watchdog notifies VAFT');
    h.ctx.doTwitchPlayerTask(false, true, 'early');
    assert.strictEqual(h.reloads.length, 1, 'VAFT cannot immediately compete with watchdog');
    assert(h.messages.includes('ReloadSkipped'));
    let pauseCalls = 0;
    const pause = h.player.pause;
    h.player.pause = () => { pauseCalls++; pause(); };
    h.ctx.doTwitchPlayerTask(true, false);
    assert.strictEqual(pauseCalls, 0, 'VAFT pause/play cannot compete with a recent watchdog reload');
    h.advance(15000);
    h.video.muted = true;
    h.ctx.doTwitchPlayerTask(false, true, 'early');
    assert.strictEqual(h.reloads.length, 2, 'VAFT recovery resumes after shared cooldown');
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.lastReloadAt, h.now());
    h.advance(18000);
    assert.strictEqual(h.reloads.length, 2, 'VAFT reload grants settling grace');
}

// Restored settings can activate an idle bootstrap without another script injection.
{
    const h = harness({ settings: { reyohoho_stable_live: 'false', reyohoho_vaft_enabled: 'false' } });
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 0, 'proxy-only mode never touches playback');
    assert.strictEqual(h.video.listeners.size, 0, 'proxy-only mode does not attach video hooks');
    h.saved.set('reyohoho_stable_live', 'true');
    h.normally(); h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, 'restored Stable Live setting activates recovery');
    h.saved.set('reyohoho_stable_live', 'false');
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 1, 'turning both modes off suppresses recovery');
    assert.strictEqual(h.video.muted, false, 'disabling modes still undoes our temporary pre-mute');
}

// Native autoplay/auto-quality preferences are not converted to a manual quality.
for (const auto of [true, undefined]) {
    const h = harness(); h.player.isAutoQualityMode = () => auto;
    h.normally(); h.advance(9000);
    assert.strictEqual(h.saved.has('video-quality'), false);
}
{
    const h = harness(); h.video.paused = true;
    h.advance(30000);
    assert.strictEqual(h.reloads.length, 0, 'initial user-paused playback is respected');
}
{
    const h = harness(); h.normally();
    h.video.paused = true; h.video.readyState = 0;
    h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, 'unintended paused black screen still recovers');
}
{
    const h = harness(); h.video.muted = true;
    h.normally(); h.advance(13000);
    assert.strictEqual(h.video.muted, true, 'never unmute a user-muted stream');
}
{
    const h = harness(); h.normally(); h.advance(9000);
    const next = Object.assign(new Events(), {
        currentTime: 0, paused: false, ended: false, readyState: 0, muted: true,
        isConnected: true, buffered: { length: 0, end: () => 0 }
    });
    h.player.getHTMLVideoElement = () => next;
    h.ctx.document.emit('canplay', next);
    assert.strictEqual(next.muted, false, 'restore audio on the replacement player-owned video');
    assert.strictEqual(h.video.muted, false, 'undo our pre-mute on a still-connected original video');
    assert.strictEqual(h.video.listeners.get('pause').size, 0, 'old video listeners are removed');
}

// A buffered range after a gap cannot keep the current playhead alive.
{
    const h = harness(); h.normally();
    const time = h.video.currentTime;
    h.video.buffered = {
        length: 2, start: i => i === 0 ? time - 1 : time + 2,
        end: i => i === 0 ? time + 0.1 : time + 12
    };
    h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, 'a later buffered range must not hide a drained playhead');
}

// Active RTE / RTE-FFZ rewind owns the native player's temporary audio state.
for (const vaft of [false, true]) {
    const h = harness();
    if (vaft) h.attachVaft();
    h.rewind();
    h.video.volume = 0;
    if (vaft) {
        let pauses = 0;
        h.player.pause = () => { pauses++; };
        h.ctx.doTwitchPlayerTask(false, true, 'early');
        h.ctx.doTwitchPlayerTask(true, false);
        assert.strictEqual(pauses, 0, 'VAFT pause/play must also respect rewind');
    }
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 0, 'rewind blocks both watchdog and VAFT, even before the first tick');
    assert.strictEqual(h.saved.has('volume'), false, 'do not save RTE temporary zero volume');
    assert.strictEqual(h.saved.has('video-muted'), false, 'do not save RTE temporary mute');
}
for (const guard of ['preload', 'hidden', 'detached', 'other-player']) {
    const h = harness(); h.normally(); h.rewind(guard !== 'preload');
    if (guard === 'hidden') h.rte.vod.visibility = 'hidden';
    if (guard === 'detached') h.rte.vod.isConnected = false;
    if (guard === 'other-player') h.video.closest = () => ({ querySelector: () => null });
    h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, guard + ' must not disable native recovery');
}
{
    const h = harness(); h.normally(); h.video.volume = 0;
    h.advance(9000);
    assert.strictEqual(h.reloads.length, 1, 'ordinary zero volume does not imply rewind');
    assert.strictEqual(h.saved.get('volume'), '0');
}
{
    const h = harness(); h.attachVaft(); h.normally(); h.advance(7000);
    h.rewind(); h.advance(30000);
    h.rte.vod.visible = false;
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), false, 'return to live starts fresh settling');
    h.advance(17000);
    h.ctx.doTwitchPlayerTask(false, true, 'early');
    h.ctx.doTwitchPlayerTask(true, false);
    assert.strictEqual(h.reloads.length, 0, 'no stale freeze or competing VAFT restart after rewind');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 1, 'a real stall can recover after return-to-live grace');
}
for (const stuck of [false, true]) {
    const h = harness(); h.attachVaft(); h.normally(); h.advance(7000);
    h.rte.busy = true;
    h.ctx.doTwitchPlayerTask(false, true, 'early');
    h.advance(stuck ? 20000 : 5000);
    assert.strictEqual(h.reloads.length, 0, 'RTE restart owns the player while busy');
    if (!stuck) h.rte.busy = false;
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), false);
    h.advance(17000);
    assert.strictEqual(h.reloads.length, 0, 'RTE restart receives startup grace');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 1, stuck ? 'stale busy cannot suppress recovery forever' : 'external restart can still fail and recover');
}
for (const event of ['emptied', 'loadstart']) {
    const h = harness(); h.attachVaft(); h.normally(); h.advance(7000);
    h.video.currentTime = 0; h.video.end = 0; h.video.readyState = 0;
    h.video.emit(event);
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), false);
    h.advance(17000);
    h.ctx.doTwitchPlayerTask(false, true, 'early');
    assert.strictEqual(h.reloads.length, 0, event + ' grants an external-source settling period');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 1, event + ' cannot permanently disable recovery');
}
{
    const h = harness(); h.normally();
    for (let i = 0; i < 19; i++) { h.video.emit('loadstart'); h.advance(1000); }
    assert.strictEqual(h.reloads.length, 1, 'repeated source events without progress cannot renew grace forever');
}
{
    const h = harness(); h.normally();
    for (let i = 0; i < 9; i++) { h.video.emit('waiting'); h.advance(1000); }
    assert.strictEqual(h.reloads.length, 1, 'ordinary buffering is not an external restart');
}
for (const replacement of ['video', 'player']) {
    const h = harness(); h.normally(); h.advance(7000);
    if (replacement === 'video') {
        const next = Object.assign(new Events(), {
            currentTime: 0, paused: false, ended: false, readyState: 0, muted: false,
            isConnected: true, buffered: { length: 0 }, closest: h.video.closest
        });
        h.player.getHTMLVideoElement = () => next;
    } else {
        h.root({ '__reactContainer$next': {
            stateNode: { setPlayerActive() {}, props: { mediaPlayerInstance: { ...h.player } } },
            sibling: { stateNode: h.state }
        } });
    }
    assert.strictEqual(h.ctx.__reyohohoPlayerRecovery.canReload('vaft'), false);
    h.advance(17000);
    assert.strictEqual(h.reloads.length, 0, replacement + ' replacement must not inherit a stale freeze');
    h.advance(1000);
    assert.strictEqual(h.reloads.length, 1, replacement + ' replacement can recover if still stalled');
    if (replacement === 'video') {
        assert.strictEqual(h.video.listeners.get('emptied').size, 0, 'detach old source listeners');
        h.video.emit('emptied');
    }
}
{
    const h = harness(); h.normally(); h.player.pause(); h.video.emit('emptied');
    h.advance(60000);
    assert.strictEqual(h.reloads.length, 0, 'external reset must not erase deliberate user pause');
}
for (const disabled of [false, true]) {
    const h = harness(); h.normally(); h.advance(9000);
    h.rewind();
    // RTE copies native mute into the VOD, then mirrors native volumechange events.
    h.rte.vod.muted = h.video.muted;
    let muted = h.video.muted;
    Object.defineProperty(h.video, 'muted', {
        get: () => muted,
        set(value) { muted = value; h.rte.vod.muted = value; }
    });
    h.video.volume = 0;
    if (disabled) h.saved.set('reyohoho_stable_live', 'false');
    h.advance(5000);
    assert.strictEqual(h.video.muted, false, 'undo our own temporary mute even during rewind or after disabling recovery');
    assert.strictEqual(h.rte.vod.muted, false, 'RTE must not inherit a temporary mute for the whole rewind');
    assert.strictEqual(h.video.volume, 0, 'RTE native background video remains silent');
    assert.strictEqual(h.saved.get('volume'), '0.7', 'do not persist RTE temporary zero volume');
    assert.strictEqual(h.ctx.document.listeners.get('volumechange').size, 0, 'audio cleanup has no long-lived owner');
    assert.strictEqual(h.reloads.length, 1);
}
{
    const h = harness(); h.video.playbackRate = 1.5;
    for (let i = 0; i < 40; i++) {
        h.video.currentTime += h.video.playbackRate;
        h.video.end = h.video.currentTime + 0.5;
        h.advance(1000);
    }
    assert.strictEqual(h.reloads.length, 0, 'live catchup speed is not a stall');
    assert.strictEqual(h.video.playbackRate, 1.5, 'do not change RTE catchup speed');
}

// A later mute choice transfers audio ownership away from our temporary pre-mute.
{
    const h = harness(); h.normally(); h.advance(9000);
    h.rewind(); h.advance(1000);
    h.video.muted = false; h.ctx.document.emit('volumechange', h.video);
    h.video.muted = true; h.ctx.document.emit('volumechange', h.video);
    h.advance(5000);
    h.rte.vod.visible = false; h.advance(1000);
    assert.strictEqual(h.video.muted, true, 'temporary-mute cleanup must preserve a later user mute');
    assert.strictEqual(h.ctx.document.listeners.get('volumechange').size, 0, 'release audio ownership listener');
}
{
    const h = harness(); h.normally(); h.advance(9000);
    const next = Object.assign(new Events(), {
        currentTime: 0, paused: false, ended: false, readyState: 0, muted: true,
        isConnected: true, buffered: { length: 0 }, closest: h.video.closest
    });
    h.player.getHTMLVideoElement = () => next;
    h.rewind(); h.advance(1000);
    next.muted = false; h.ctx.document.emit('volumechange', next);
    next.muted = true; h.ctx.document.emit('volumechange', next);
    h.advance(5000);
    h.rte.vod.visible = false; h.advance(1000);
    assert.strictEqual(next.muted, true, 'respect later mute on the replacement video');
    assert.strictEqual(h.video.muted, false, 'still undo our pre-mute on the original connected video');
}
// RTE source teardown pauses are not new user intent, in either pause observer.
for (const vaft of [false, true]) for (const paused of [false, true]) {
    const h = harness();
    if (vaft) h.attachVaft();
    h.normally();
    if (paused) h.player.pause();
    h.rte.busy = true; h.advance(1000);
    h.player.pause(); h.video.readyState = 0; h.video.end = h.video.currentTime;
    h.video.emit('emptied'); h.advance(4000);
    h.rte.busy = false; h.advance(60000);
    assert.strictEqual(h.reloads.length > 0, !paused, 'RTE pause is programmatic but a preexisting user pause is preserved');
}

// The exact maintained generator patch produces the shipping VAFT integration.
const clean = vaftSource.replace(bridge + '\n', '')
    .replace("if ((!playerBufferState.weJustPaused || (Date.now() - playerBufferState.weJustPaused) > 2000) && !window.__reyohohoPlayerRecovery?.isProgrammaticPause?.(video))", "if (!playerBufferState.weJustPaused || (Date.now() - playerBufferState.weJustPaused) > 2000)")
    .replace("        if ((isReload || isPausePlay) && window.__reyohohoPlayerRecovery && !window.__reyohohoPlayerRecovery.canReload('vaft')) {\n            if (isReload) postTwitchWorkerMessage('ReloadSkipped');\n            return;\n        }\n", '')
    .replace("            window.__reyohohoPlayerRecovery?.noteReload('vaft');\n", '');
assert.strictEqual(sync.applyPlayerRecoveryPatches(clean), vaftSource);
assert(!vaftSource.includes('reyohohoStallWatchdog'));
assert(!syncSource.includes('STALL_WATCHDOG'));

// The same player URL is used in a separate window and in sidebar previews.
{
    const userscript = read('dist/userscript/reyohoho-twitch.user.js');
    assert.match(userscript, /^\/\/ @match\s+https:\/\/player\.twitch\.tv\/\*$/m);
    const frame = { location: new URL('https://player.twitch.tv/?channel=alpha'), window: { self: {}, top: {} } };
    vm.runInNewContext(userscript, frame);
    assert(!frame.__rteDiagnosticHooks && !frame.window.__REYOHOHO_USERSCRIPT__, 'no hooks in player iframes');
}
{
    let callback, observers = 0, injections = 0;
    const context = vm.createContext({
        isUserscript: true, vaftEnabled: true, vaftInitialized: false, vaftRootObserver: null,
        document: { createElement: () => ({ remove() {} }) },
        MutationObserver: class {
            constructor(fn) { callback = fn; }
            observe() { observers++; }
            disconnect() { observers--; }
        }
    });
    vm.runInContext(extractFunction(read('src/content.js'), 'injectVAFT'), context);
    context.injectVAFT();
    context.injectVAFT();
    assert.strictEqual(observers, 1, 'document-start and settings load share one observer');
    callback(); // doctype only
    context.document.documentElement = { appendChild() { injections++; } };
    callback();
    context.injectVAFT();
    assert.strictEqual(injections, 1, 'inject once as soon as the root is available');
    assert.strictEqual(observers, 0);
}

// Exercise the real content settings loader and storage-event handler.
async function checkSettingsMirrors() {
    const content = read('src/content.js');
    const saved = new Map(), reloads = [];
    const note = { hidden: false };
    let changed;
    const context = vm.createContext({
        console, localStorage: {
            getItem: key => saved.get(key) ?? null,
            setItem: (key, value) => saved.set(key, String(value))
        },
        storageAdapter: { get: async () => ({
            extensionEnabled: true, vaftEnabled: true, stableLiveEnabled: true,
            ircProxyEnabled: true, hideAudioOnlyEnabled: true, playbackNoteDismissed: true
        }) },
        diagnostics: { async flush() {} },
        location: { reload: () => reloads.push(new Map(saved)) },
        getProxyProvider: () => ({ id: 'auto' }), injectVAFT() {}, resetPicker() {}, currentChannel: () => null,
        proxyProviderId: 'auto', panelCompact: false, playbackNoteDismissed: false, extensionEnabled: true,
        document: { querySelectorAll: selector => selector === '.reyohoho-playback-note' ? [note] : [] },
        vaftEnabled: false, vaftInitialized: false, stableLiveEnabled: false,
        ircProxyEnabled: false, hideAudioOnlyEnabled: false, ircProxyAvailable: true,
        isExtension: true, api: { storage: { onChanged: { addListener: fn => { changed = fn; } } } },
        updateAllPanels() {}, ircProxyState: () => ({}), proxyStatus: {},
        dispatchIrcProxyDrop() {}, tubernetAdEnabled: false
    });
    for (const name of [
        'isExtensionEnabledSync', 'isStableLiveEnabledSync', 'isIrcProxyEnabledSync',
        'isIrcProxyAvailableSync', 'isHideAudioOnlyEnabledSync', 'saveStableLiveToLocalStorage',
        'saveExtensionToLocalStorage', 'saveVaftToLocalStorage', 'saveIrcProxyEnabledToLocalStorage',
        'saveHideAudioOnlyToLocalStorage', 'loadSettings', 'setPlaybackNoteDismissed'
    ]) vm.runInContext(extractFunction(content, name), context);
    const start = content.indexOf('    // Listen for storage changes (extensions)');
    const end = content.indexOf('    // Main initialization', start);
    assert(start >= 0 && end > start);
    vm.runInContext(content.slice(start, end), context);
    await context.loadSettings();
    assert.strictEqual(reloads.length, 1);
    for (const key of ['reyohoho_enabled', 'reyohoho_stable_live', 'reyohoho_vaft_enabled',
        'reyohoho_irc_proxy_enabled', 'reyohoho_hide_audio_only']) {
        assert.strictEqual(reloads[0].get(key), 'true', key + ' is mirrored before the document-start reload');
    }
    await context.loadSettings();
    assert.strictEqual(reloads.length, 1, 'no reload loop once settings are mirrored');
    assert.equal(context.playbackNoteDismissed, true, 'prior dismissal is restored before panel creation');
    changed({ playbackNoteDismissed: { newValue: true } }, 'local');
    assert.equal(note.hidden, true, 'another tab can dismiss the warning');
    changed({ playbackNoteDismissed: {} }, 'local');
    assert.equal(note.hidden, false, 'clearing preferences restores the warning');
    changed({
        extensionEnabled: { newValue: false }, vaftEnabled: { newValue: false },
        stableLiveEnabled: { newValue: false }
    }, 'local');
    assert.strictEqual(saved.get('reyohoho_enabled'), 'false', 'master flag reaches MAIN-world recovery');
    assert.strictEqual(saved.get('reyohoho_vaft_enabled'), 'false', 'VAFT flag reaches MAIN-world recovery');
    assert.strictEqual(saved.get('reyohoho_stable_live'), 'false');
    changed({ extensionEnabled: {}, vaftEnabled: {} }, 'local');
    assert.strictEqual(saved.get('reyohoho_enabled'), 'true', 'removed master setting uses the enabled default');
    assert.strictEqual(saved.get('reyohoho_vaft_enabled'), 'false', 'removed VAFT setting uses the disabled default');
}
checkSettingsMirrors().then(() => console.log('player-recovery-selfcheck: ok')).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
