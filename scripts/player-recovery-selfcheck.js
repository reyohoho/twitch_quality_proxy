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
    emit(name, target = this) {
        for (const callback of [...(this.listeners.get(name) || [])]) callback({ target });
    }
}
function harness(options = {}) {
    let now = 1700000000000, timerId = 0, root, offline = false;
    const timers = new Map(), reloads = [], messages = [];
    const saved = new Map(Object.entries({ reyohoho_stall_verbose: 'false', reyohoho_stable_live: 'true', ...options.settings }));
    const video = Object.assign(new Events(), {
        currentTime: 100, paused: false, ended: false, readyState: 2, muted: false,
        volume: 0.7, isConnected: true, tagName: 'VIDEO', end: 100.5, bufferCount: 1,
        seekable: { length: 0 }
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
            return offline && selector.includes('offline') ? {} : null;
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
        console: { log() {}, warn() {} }, document, localStorage,
        navigator: { onLine: true },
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
    }
    return {
        ctx, video, player, state, saved, reloads, timers, messages, advance, normally, attachVaft,
        offline(value) { offline = value; },
        root(value) { root = value; }, makeRoot,
        now: () => now
    };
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
{
    const h = harness(); h.normally(40);
    assert.strictEqual(h.reloads.length, 0, 'thin healthy live-edge buffer is not a stall');
    h.advance(140000);
    assert.strictEqual(h.reloads.length, 6, 'six recoveries per five minutes');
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

// The exact maintained generator patch produces the shipping VAFT integration.
const clean = vaftSource.replace(bridge + '\n', '')
    .replace("        if ((isReload || isPausePlay) && window.__reyohohoPlayerRecovery && !window.__reyohohoPlayerRecovery.canReload('vaft')) {\n            if (isReload) postTwitchWorkerMessage('ReloadSkipped');\n            return;\n        }\n", '')
    .replace("            window.__reyohohoPlayerRecovery?.noteReload('vaft');\n", '');
assert.strictEqual(sync.applyPlayerRecoveryPatches(clean), vaftSource);
assert(!vaftSource.includes('reyohohoStallWatchdog'));
assert(!syncSource.includes('STALL_WATCHDOG'));
// Exercise the real content settings loader and storage-event handler.
async function checkSettingsMirrors() {
    const content = read('src/content.js');
    const saved = new Map(), reloads = [];
    let changed;
    const context = vm.createContext({
        console, localStorage: {
            getItem: key => saved.get(key) ?? null,
            setItem: (key, value) => saved.set(key, String(value))
        },
        storageAdapter: { get: async () => ({
            extensionEnabled: true, vaftEnabled: true, stableLiveEnabled: true,
            ircProxyEnabled: true, hideAudioOnlyEnabled: true
        }) },
        location: { reload: () => reloads.push(new Map(saved)) },
        getProxyProvider: () => ({ id: 'auto' }), injectVAFT() {},
        proxyProviderId: 'auto', panelCompact: false, extensionEnabled: true,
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
        'saveHideAudioOnlyToLocalStorage', 'loadSettings'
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
