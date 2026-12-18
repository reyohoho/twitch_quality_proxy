// ==UserScript==
// @name         ReYohoho Twitch Proxy + VAFT
// @namespace    https://github.com/reyohoho
// @version      2.8.22
// @description  Возвращает выбор 1080p и 1440p на Twitch в России. Видео загружается напрямую с серверов Twitch.
// @author       ReYohoho
// @match        https://www.twitch.tv/*
// @match        https://twitch.tv/*
// @match        https://player.twitch.tv/*
// @grant        none
// @run-at       document-start
// @updateURL    https://github.com/reyohoho/twitch_quality_proxy/raw/refs/heads/universal/dist/userscript/reyohoho-twitch.user.js
// @downloadURL  https://github.com/reyohoho/twitch_quality_proxy/raw/refs/heads/universal/dist/userscript/reyohoho-twitch.user.js
// ==/UserScript==

(function () {
    if (location.hostname === 'player.twitch.tv' && window.self !== window.top) return;

function createDiagnosticId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Self-contained so the same recorder can run inside the existing player Workers.
function createDiagnosticRecorder(source, emit) {
    const events = [];
    let dropped = 0;
    function clean(value, depth = 0) {
        if (value == null) return null;
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        if (typeof value === 'string') return value
            .replace(/https?:\/\/[^\s"'<>]+/gi, url => url.replace(/\/\/[^/@\s]+:[^/@\s]+@/, '//').split(/[?#]/)[0])
            .replace(/\b(?:Bearer|OAuth)\s+[^\s,;"']+/gi, '[credential]')
            .replace(/((?:["']?(?:access[_-]?token|auth(?:orization)?|auth-token|token|sig(?:nature)?|password|cookie|client[_-]?integrity|device[_-]?id)["']?)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
            .replace(/\b[A-Za-z0-9_+/=-]{48,}\b/g, '[opaque]')
            .slice(0, 1200);
        if (depth >= 4) return '[depth]';
        if (value instanceof Error || (value && typeof value.stack === 'string')) {
            return { name: clean(value.name), message: clean(value.message), stack: clean(value.stack) };
        }
        if (Array.isArray(value)) return value.slice(0, 24).map(v => clean(v, depth + 1));
        if (typeof value !== 'object') return String(value).slice(0, 80);
        const result = {};
        for (const key of Object.keys(value).slice(0, 32)) {
            if (/token|auth|cookie|password|secret|signature|^sig$|integrity|device.?id|^headers$|^body$|^value$|^__proto__$|^constructor$|^prototype$/i.test(key)) continue;
            try { result[key.slice(0, 80)] = clean(value[key], depth + 1); } catch (_) {}
        }
        return result;
    }
    function record(type, data, at = Date.now()) {
        try {
            let safe = clean(data);
            if (JSON.stringify(safe).length > 5000) safe = { truncated: true, summary: JSON.stringify(safe).slice(0, 1200) };
            const event = { at, source: source.slice(0, 40), type: String(type).slice(0, 60), data: safe };
            if (emit) emit(event);
            else {
                events.push(event);
                if (events.length > 128) { events.shift(); dropped++; }
            }
        } catch (_) {}
    }
    function captureConsole() {
        for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
            const original = console[level];
            if (typeof original !== 'function') continue;
            console[level] = function (...args) {
                try {
                    if (typeof args[0] === 'string' && /\[(?:ReYohoho|AD DEBUG)/i.test(args[0])) record('console.' + level, args);
                } catch (_) {}
                return Reflect.apply(original, this, args);
            };
        }
    }
    return { record, clean, captureConsole, events, get dropped() { return dropped; } };
}

// One bounded snapshot correlates route selection with the page's playback observation.
function recordDiagnosticProxyCheck(recorder, attempt, result) {
    try {
        if (!recorder) return null;
        const state = { attempt: attempt?.attempt || createDiagnosticId(), startedAt: attempt?.startedAt ?? Date.now(),
            ...result, at: Date.now() };
        recorder.proxyCheck = state;
        recorder.record('proxy.selection', state);
        return state;
    } catch (_) { return null; }
}

function diagnosticNetworkUrl(raw) {
    try {
        const url = new URL(raw);
        if (!/^https?:$/.test(url.protocol) || url.pathname === '/api/diagnostics/reports') return null;
        if (!(url.hostname === 'twitch.tv' || url.hostname.endsWith('.twitch.tv')
            || url.hostname.endsWith('.ttvnw.net') || url.hostname.endsWith('.rte.net.ru') || url.hostname === 'proxy16.eventlab.dev'
            || url.hostname.endsWith('.luminous.dev') || url.hostname.endsWith('.cdn-perfprod.com'))) return null;
        // Paths are useful for playlist/segment correlation; query strings can contain account credentials.
        return { host: url.hostname, path: url.pathname.slice(0, 400), kind: /usher\.ttvnw/.test(url.href) ? 'master'
            : /\.m3u8$|\/playlist\//.test(url.pathname) ? 'playlist'
            : /\.(?:ts|m4s|mp4|aac)$/.test(url.pathname) ? 'segment' : 'other' };
    } catch (_) { return null; }
}

function createDiagnosticsDelivery(storage, request, endpoints, clock = Date.now) {
    const PREFIX = 'rteDiagnosticReport:';
    const ID_KEY = 'rteDiagnosticInstallation';
    const TTL = 24 * 60 * 60 * 1000;
    let active = false, serial = Promise.resolve();
    function exclusive(fn) {
        const task = serial.then(fn, fn);
        serial = task.catch(() => {});
        return task;
    }
    async function pending() {
        const all = await storage.get(null);
        const items = [];
        for (const [key, item] of Object.entries(all)) {
            if (!key.startsWith(PREFIX)) continue;
            if (!item?.report || clock() - item.report.createdAt > TTL) await storage.remove(key);
            else items.push({ key, ...item });
        }
        return items.sort((a, b) => a.report.createdAt - b.report.createdAt);
    }
    async function installationId() {
        const settings = await storage.get([ID_KEY]);
        const id = settings[ID_KEY] || createDiagnosticId();
        if (!settings[ID_KEY]) await storage.set({ [ID_KEY]: id });
        return id;
    }
    async function enqueue(input) {
        return exclusive(async () => {
            const report = { ...input, installationId: await installationId() };
            const bytes = new TextEncoder().encode(JSON.stringify(report)).length;
            if (bytes > 64 * 1024 || !/^[\da-f-]{36}$/i.test(report.id)) throw new Error('Invalid diagnostic report');
            const items = await pending();
            while (items.length >= 32) await storage.remove(items.shift().key);
            await storage.set({ [PREFIX + report.id]: { report, attempts: 0, nextAt: 0 } });
            return true;
        });
    }
    async function drain() {
        if (active) return;
        active = true;
        try {
            // One bounded batch per wake-up keeps service-worker work below its lifetime limits.
            const items = (await pending()).filter(i => i.nextAt <= clock()).slice(0, 2);
            for (const item of items) {
                let accepted = false;
                const offset = parseInt(item.report.installationId.slice(0, 4), 16) % endpoints.length;
                for (let i = 0; i < endpoints.length; i++) {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 4000);
                    try {
                        const response = await request(endpoints[(offset + i) % endpoints.length], {
                            method: 'POST', body: JSON.stringify(item.report),
                            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
                            // Ordinary CORS, not privileged cross-origin access requiring new host permissions.
                            mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal
                        });
                        if (!response.ok) continue;
                        const ack = await response.json();
                        if (ack.accepted === true && ack.id === item.report.id) { accepted = true; break; }
                    } catch (_) { /* The next first-party server may be reachable. */ }
                    finally { clearTimeout(timeout); }
                }
                await exclusive(async () => {
                    if (accepted) await storage.remove(item.key);
                    else {
                        const current = await storage.get([item.key]);
                        if (!current[item.key]) return;
                        const attempts = Math.min(item.attempts + 1, 12);
                        const nextAt = clock() + Math.min(3600000, 30000 * 2 ** attempts) + Math.floor(Math.random() * 10000);
                        await storage.set({ [item.key]: { report: item.report, attempts, nextAt } });
                    }
                });
            }
        } finally { active = false; }
    }
    return { enqueue, drain, getInstallationId: () => exclusive(installationId) };
}



// This bootstrap runs in MAIN world before the existing fetch/Worker hooks.
function installDiagnosticHooks(source, network) {
    if (globalThis.__rteDiagnosticHooks) return;
    globalThis.__rteDiagnosticHooks = true;
    const worker = typeof document === 'undefined';
    let ready = worker, budget = 0, criticalBudget = 0, windowAt = Date.now();
    const early = [];
    function send(event, critical = false) {
        if (Date.now() - windowAt > 60000) { budget = 0; criticalBudget = 0; windowAt = Date.now(); }
        if (critical ? ++criticalBudget > 32 : ++budget > 240) return;
        // RTE releases bootstrap blob URLs on the first message; let synchronous imports finish first.
        if (worker) queueMicrotask(() => { try { postMessage({ key: 'rte-diagnostic', event }); } catch (_) {} });
        else if (!ready) { early.push(event); if (early.length > 64) early.shift(); }
        else window.dispatchEvent(new CustomEvent('rte-diagnostic', { detail: JSON.stringify(event) }));
    }
    const recorder = createDiagnosticRecorder(source, event => send(event,
        !worker && /^(?:recovery\.(?:reload|progress|unconfirmed)|proxy\.(?:route|playback(?:-error)?)|video\.recovered)$/.test(event.type)));
    globalThis.__rteDiagnostics = recorder;
    recorder.captureConsole();
    addEventListener('error', event => recorder.record('javascript.error', {
        message: event.message, file: event.filename, line: event.lineno, column: event.colno, error: event.error
    }));
    addEventListener('unhandledrejection', event => recorder.record('javascript.rejection', event.reason));

    const counts = new Map();
    function count(data) {
        const key = data.host + ':' + data.kind + ':' + (data.status ?? data.error ?? 'resource') + ':' + (data.responseType || '');
        let c = counts.get(key);
        if (!c) {
            if (counts.size >= 64) return;
            c = { host: data.host, kind: data.kind, status: data.status, error: data.error, responseType: data.responseType, count: 0, totalMs: 0, maxMs: 0, bytes: 0 };
            counts.set(key, c);
        }
        c.count++;
        c.totalMs += data.ms || 0;
        c.maxMs = Math.max(c.maxMs, data.ms || 0);
        c.bytes += data.bytes || 0;
    }
    if (network && typeof fetch === 'function') {
        const realFetch = globalThis.fetch;
        globalThis.fetch = function (input, init) {
            const url = diagnosticNetworkUrl(typeof input === 'string' ? input : input?.url || input?.href);
            const start = performance.now();
            const mode = init?.mode || input?.mode || 'cors';
            const signal = init?.signal || input?.signal;
            function failure(error) {
                if (signal?.aborted && signal.reason === 'rte-proxy-selected') return;
                const data = { ...url, phase: 'headers', mode, aborted: !!signal?.aborted,
                    error: typeof error?.name === 'string' ? error.name : signal?.aborted ? 'AbortError' : 'UnknownError',
                    message: typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : String(error),
                    ms: Math.round(performance.now() - start) };
                count(data);
                recorder.record('network.error', data);
            }
            let result;
            try { result = Reflect.apply(realFetch, this, arguments); }
            catch (error) { if (url) failure(error); throw error; }
            if (url) {
                // Observe headers only: never clone/consume a media body or change the returned promise.
                Promise.resolve(result).then(response => {
                    const data = { ...url, phase: 'headers', mode, responseType: response.type, status: response.status, ms: Math.round(performance.now() - start) };
                    count(data);
                    if (response.type === 'opaque' || response.type === 'opaqueredirect') recorder.record('network.opaque', data);
                    else if (!response.ok) recorder.record('network.error', data);
                }, failure).catch(() => {});
            }
            return result;
        };
    }
    try {
        const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                const url = diagnosticNetworkUrl(entry.name);
                if (!url) continue;
                const data = { ...url, phase: 'resource', ms: Math.round(entry.duration), bytes: entry.encodedBodySize,
                    transferBytes: entry.transferSize, firstByteMs: Math.round(entry.responseStart - entry.startTime),
                    timingRestricted: entry.responseStart === 0, initiator: entry.initiatorType };
                count(data);
                if (entry.duration > 2000 || url.kind === 'master') recorder.record('network.resource', data);
            }
        });
        observer.observe({ type: 'resource', buffered: true });
    } catch (_) {}
    setInterval(() => {
        if (counts.size) recorder.record('network.summary', [...counts.values()]);
        counts.clear();
    }, 30000);
    if (worker) return;

    window.addEventListener('rte-diagnostics-ready', () => {
        ready = true;
        for (const event of early.splice(0)) window.dispatchEvent(new CustomEvent('rte-diagnostic', { detail: JSON.stringify(event) }));
    });
    // Function declarations must be visible to the worker bootstrap.
    globalThis.__rteDiagnosticWorkerSource = ';(() => { try {\n' + createDiagnosticRecorder.toString() + '\n'
        + diagnosticNetworkUrl.toString() + '\n(' + installDiagnosticHooks.toString() + ')("worker", true);\n} catch (_) {} })();\n';
    const OriginalWorker = window.Worker;
    let workerSequence = 0;
    if (OriginalWorker) {
        class DiagnosticWorker extends OriginalWorker {
            constructor(url, options) {
                super(url, options);
                try {
                    this.__rteWorkerId = ++workerSequence;
                    this.addEventListener('error', event => recorder.record('worker.error', {
                        message: event.message, file: event.filename, line: event.lineno,
                        workerId: this.__rteWorkerId, hooks: this.__rteWorkerHooks || {}, module: options?.type === 'module'
                    }));
                    this.addEventListener('message', event => {
                        if (event.data?.key === 'rte-diagnostic' && event.data.event) send(event.data.event);
                    });
                } catch (_) {}
            }
        }
        Object.defineProperty(DiagnosticWorker, 'toString', { value: () => 'function Worker() { [native code] }' });
        window.Worker = DiagnosticWorker;
    }

    recorder.record('environment', {
        userAgent: navigator.userAgent, platform: navigator.platform, language: navigator.language,
        hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory,
        connection: navigator.connection && { effectiveType: navigator.connection.effectiveType, downlink: navigator.connection.downlink, rtt: navigator.connection.rtt, saveData: navigator.connection.saveData },
        capabilities: { readableStream: typeof ReadableStream !== 'undefined', abortAny: typeof AbortSignal.any === 'function', worker: !!OriginalWorker }
    });
    let previous = performance.now(), path = location.pathname, startedAt = performance.now(), firstPlaying = false;
    let observed = null, stallAt = 0, lastVideoTime = -1, lastFrames = -1, hasPlayed = false, stalled = false, overlay = '';
    const observedVideos = new WeakSet();
    let proxyObservation = null, lastProxyAttempt = null;
    function finishProxyPlayback(outcome, reason) {
        if (!proxyObservation) return;
        const pending = proxyObservation;
        proxyObservation = null;
        recorder.record(outcome === 'stalled' ? 'proxy.playback-error' : 'proxy.playback', {
            attempt: pending.attempt, outcome, reason, ms: Math.round(performance.now() - pending.started),
            changed: pending.changed, video: snapshot(mainVideo())
        });
    }
    window.addEventListener('rte-proxy-check', event => {
        try {
            if (typeof event.detail !== 'string' || event.detail.length > 2000) return;
            const check = JSON.parse(event.detail);
            if (!check.observe || !/^[a-f0-9-]{36}$/i.test(check.attempt) || !Number.isFinite(check.at)
                || Math.abs(Date.now() - check.at) > 60000 || !['active', 'direct', 'error', 'disabled'].includes(check.status)) return;
            if (check.status === 'disabled') { finishProxyPlayback('unobserved', 'disabled'); return; }
            if (check.attempt === lastProxyAttempt) return;
            finishProxyPlayback('unobserved', 'superseded');
            lastProxyAttempt = check.attempt;
            proxyObservation = { attempt: check.attempt, changed: !!check.changed, started: performance.now(),
                eligibleSince: null, time: -1, frames: -1, ticks: 0, video: null };
            recorder.record('proxy.route', { attempt: check.attempt, status: check.status, proxy: check.proxy,
                live: check.live, failed: check.failed, candidates: check.candidates, transferFailures: check.transferFailures, changed: !!check.changed });
        } catch (_) {}
    });
    function observeProxyPlayback(video, state, now) {
        const pending = proxyObservation;
        if (!pending) return;
        const blocked = !state || !state.mainPlayer ? 'no-main-video' : state.hidden ? 'hidden'
            : state.online === false ? 'offline' : state.paused ? 'paused'
            : state.seeking || state.ended || state.rteRewind || state.rteRestart ? 'external-control' : null;
        if (!blocked) {
            if (pending.eligibleSince === null) pending.eligibleSince = now;
            const sameVideo = pending.video === video;
            const hasFrames = state.width > 0 && state.height > 0 && Number.isFinite(state.totalFrames) && pending.frames >= 0;
            const timeAdvanced = sameVideo && state.time - pending.time > 0.05;
            const advancing = state.readyState >= 2 && !state.error && timeAdvanced
                && (!hasFrames || state.totalFrames > pending.frames);
            pending.ticks = advancing ? pending.ticks + 1 : 0;
            if (advancing || !sameVideo) pending.eligibleSince = now;
            if (pending.ticks >= 2) { finishProxyPlayback('progress', 'primary-video-advancing'); return; }
            if (now - pending.eligibleSince >= 45000) { finishProxyPlayback('stalled', 'no-primary-video-progress'); return; }
        } else {
            pending.eligibleSince = null;
            pending.ticks = 0;
        }
        pending.video = video;
        pending.time = state?.time ?? -1;
        pending.frames = state?.totalFrames ?? -1;
        if (now - pending.started >= 60000) finishProxyPlayback('unobserved', blocked || 'insufficient-observation');
    }
    function mainVideo() {
        return document.querySelector('.video-player video:not(.rte-lr-vod-video)')
            || document.querySelector('[data-a-target="video-player"] video:not(.rte-lr-vod-video)');
    }
    function resetProgress() {
        stallAt = 0; lastVideoTime = -1; lastFrames = -1; hasPlayed = false; stalled = false;
    }
    function checkNavigation(now) {
        if (path === location.pathname) return;
        recorder.record('navigation', { from: path, to: location.pathname });
        path = location.pathname; startedAt = now; firstPlaying = false; resetProgress();
        finishProxyPlayback('unobserved', 'navigation');
    }
    function recordStart(video) {
        const now = performance.now();
        checkNavigation(now);
        if (video === observed) hasPlayed = true;
        if (firstPlaying || video !== mainVideo()) return;
        firstPlaying = true;
        recorder.record('video.start', { ms: Math.round(now - startedAt) });
    }
    document.addEventListener('playing', event => {
        if (event.target?.tagName === 'VIDEO') recordStart(event.target);
    }, true);
    function snapshot(video) {
        if (!video) return null;
        let ahead = 0, edge = null;
        try {
            const buffered = video.buffered;
            for (let i = 0; i < buffered.length; i++) {
                if (buffered.start(i) <= video.currentTime && video.currentTime <= buffered.end(i)) ahead = buffered.end(i) - video.currentTime;
            }
        } catch (_) {}
        let quality;
        try { quality = video.getVideoPlaybackQuality?.(); } catch (_) {}
        try {
            const seekable = video.seekable;
            if (seekable.length) edge = seekable.end(seekable.length - 1);
        } catch (_) {}
        const recovery = window.__reyohohoPlayerRecovery;
        return { time: video.currentTime, ahead, readyState: video.readyState, networkState: video.networkState,
            paused: video.paused, seeking: video.seeking, ended: video.ended, muted: video.muted, rate: video.playbackRate,
            width: video.videoWidth, height: video.videoHeight, totalFrames: quality?.totalVideoFrames, droppedFrames: quality?.droppedVideoFrames,
            error: video.error && { code: video.error.code, message: video.error.message },
            mainPlayer: video === mainVideo(),
            liveDelay: video.readyState >= 2 && edge !== null && edge < 2 ** 30 && edge >= video.currentTime ? edge - video.currentTime : null,
            hidden: document.hidden, online: navigator.onLine, inAdBreak: recovery?.vaft?.state?.inAdBreak,
            lastReloadAt: recovery?.lastReloadAt,
            rteRewind: !!document.querySelector('.rte-lr-vod-video'),
            rteRestart: !!document.querySelector('.rte-restart-player-button[aria-busy="true"]') };
    }
    globalThis.__rteDiagnosticVideo = () => snapshot(observed);
    setInterval(() => {
        try {
            const now = performance.now();
            const lagMs = Math.max(0, Math.round(now - previous - 5000));
            previous = now;
            checkNavigation(now);
            const video = mainVideo() || document.querySelector('video:not(.rte-lr-vod-video)');
            if (video && !observedVideos.has(video)) {
                observedVideos.add(video);
                recorder.record('video.attached', {});
                for (const type of ['loadstart', 'loadedmetadata', 'playing', 'waiting', 'stalled', 'pause', 'seeking', 'seeked', 'ended', 'error', 'emptied']) {
                    video.addEventListener(type, () => {
                        recorder.record('video.' + type, snapshot(video));
                        if (type === 'loadstart' || type === 'emptied') {
                            if (video === observed) resetProgress();
                        }
                        if (type === 'playing') recordStart(video);
                    });
                }
            }
            if (observed !== video) resetProgress();
            observed = video;
            const state = snapshot(video);
            recorder.record('video.sample', { ...state, lagMs, path, noVideo: !video });
            observeProxyPlayback(video, state, now);
            if (video) {
                if (state.totalFrames > 0 || (video.readyState >= 2 && video.currentTime > 0)) hasPlayed = true;
                const framesAdvanced = state.totalFrames > lastFrames;
                const timeChanged = Math.abs(video.currentTime - lastVideoTime) > 0.05;
                const frozen = !video.paused && !video.seeking && !video.ended && !document.hidden
                    && navigator.onLine !== false && !state.rteRewind && !state.rteRestart
                    && lastVideoTime >= 0 && !timeChanged && !framesAdvanced;
                if (frozen) {
                    if (!stallAt) stallAt = now - 5000;
                    if (!stalled && now - stallAt >= 8000) {
                        stalled = true;
                        recorder.record(hasPlayed ? 'video.freeze' : 'video.startup-stall', { ...state, ms: Math.round(now - stallAt) });
                    }
                } else {
                    if (stalled && !video.paused && !video.seeking && !video.ended && !video.error && video.readyState >= 2
                        && !state.rteRewind && !state.rteRestart && (video.currentTime - lastVideoTime > 0.05 || framesAdvanced)) {
                        recorder.record('video.recovered', { ...state, ms: Math.round(now - stallAt) });
                    }
                    stallAt = 0; stalled = false;
                }
                lastVideoTime = video.currentTime;
                lastFrames = state.totalFrames ?? -1;
            }
            const message = document.querySelector('[data-a-target="player-overlay-content"]')?.textContent?.trim().slice(0, 400) || '';
            if (message !== overlay) { overlay = message; if (message) recorder.record('player.overlay', { message }); }
        } catch (error) { recorder.record('diagnostics.observation-error', error); }
    }, 5000);
    for (const type of ['online', 'offline', 'visibilitychange']) {
        (type === 'visibilitychange' ? document : window).addEventListener(type, () => recorder.record('page.' + type, { hidden: document.hidden, online: navigator.onLine }));
    }
}

try { installDiagnosticHooks('main', true);
globalThis.__rteDiagnostics.record('bootstrap', { version: '2.8.22', platform: 'userscript' });
} catch (error) { console.warn('[ReYohoho] Diagnostics bootstrap unavailable:', error.name); }

// ============================================
// ReYohoho Twitch Proxy - Constants
// ============================================

const VERSION = '2.8.22';
// Distinct networks first. The protected EventLab relay terminates TLS at DDG.
// It is a last-resort route and never gets the Twitch account cookie as an extra parameter.
const DDG_RELAY = 'https://proxy16.eventlab.dev/';
const PROXY_SERVERS = [
    'proxy4', 'proxy7', 'proxy5', 'proxy-backup-ro', 'proxy6',
    'proxy9', 'proxy13', 'proxy8', 'proxy10', 'proxy14',
    'proxy18', 'proxy15', 'proxy11', 'proxy20', 'proxy19', 'proxy17'
].map(name => 'https://' + name + '.rte.net.ru' + (name === 'proxy19' ? ':9443/' : '/'));
PROXY_SERVERS.push(DDG_RELAY);

function canSendTwitchAuth(base) {
    return PROXY_SERVERS.includes(base) && base !== DDG_RELAY;
}

// The DDG-only vhost sets this marker after validating the peer address.
function validRelayResponse(base, response) {
    return base !== DDG_RELAY || (!response.redirected && response.headers.get('X-RTE-Relay') === 'eventlab-ddg');
}

// Playlist servers the user can pick in the panel. 'auto' (default) = first
// reachable PROXY_SERVERS entry; a ReYohoho server = that one first, the rest
// as fallback. Third-party ones (`live`: URL template, {channel} = login) get
// live playlists only and never the user's token; VODs stay on ReYohoho.
// No ReYohoho server usable (down or overloaded) -> live goes to the first
// answering third-party one, a picked third-party one that's down -> ReYohoho
// (findLiveProvider). Drops count through ReYohoho only.
const LUMINOUS_QUERY = 'allow_source=true&allow_audio_only=true&allow_spectre=false&fast_bread=true&type=any&player=twitchweb';
const PROXY_PROVIDERS = [
    { id: 'auto', label: 'Авто' },
    ...PROXY_SERVERS.map((base) => {
        const id = base.split('/')[2].split('.')[0];
        return { id, label: base === DDG_RELAY ? 'proxy16 · DDG · без OAuth' : id, base };
    }),
    { id: 'luminous-eu', label: 'Luminous EU', live: 'https://eu.luminous.dev/playlist/{channel}?' + LUMINOUS_QUERY },
    { id: 'luminous-eu2', label: 'Luminous EU2', live: 'https://eu2.luminous.dev/playlist/{channel}?' + LUMINOUS_QUERY },
    { id: 'luminous-as', label: 'Luminous AS', live: 'https://as.luminous.dev/playlist/{channel}?' + LUMINOUS_QUERY },
    // TTV LOL API: the query is percent-encoded into the path, a plain one gets HTTP 500.
    { id: 'perfprod-as', label: 'PerfProd AS', live: 'https://lb-as.cdn-perfprod.com/playlist/{channel}.m3u8%3Fplatform%3Dweb%26allow_source%3Dtrue%26allow_audio_only%3Dtrue%26fast_bread%3Dtrue' }
];
const DIAGNOSTICS_ENDPOINTS = Array.from({ length: 7 }, (_, i) => `https://rtp-anal${i + 1}.rte.net.ru/api/diagnostics/reports`);

const PROVIDER_CHECK_CHANNEL = 'lofigirl'; // live 24/7, so a probe always has a playlist to return
const PROVIDER_CHECK_TIMEOUT = 8000;

function getProxyProvider(id) {
    return PROXY_PROVIDERS.find((p) => p.id === id) || PROXY_PROVIDERS[0];
}

// This is a soft, per-runtime backoff. A failed route remains usable as a last resort.
// The last successful automatic choice is persisted by each platform.
const proxyRetryAt = new Map();
function proxyServersFor(provider, lastAvailableProxy) {
    const manual = PROXY_SERVERS.includes(provider?.base) ? provider.base : null;
    const preferred = manual || (provider?.id === 'auto' && lastAvailableProxy !== DDG_RELAY ? lastAvailableProxy : null);
    const now = Date.now();
    const priority = s => s === manual ? -2 : proxyRetryAt.get(s) > now ? 1 : s === preferred ? -1 : 0;
    return [...PROXY_SERVERS].sort((a, b) => priority(a) - priority(b));
}

// Start backups 100 ms apart with a bounded number of outstanding requests.
// Keep the first route's priority for a short window, or its full timeout in manual mode.
function firstWorkingRoute(servers, probe, manual = false, limit = 5) {
    return new Promise(resolve => {
        const controller = new AbortController();
        let next = 0, active = 0, failed = 0, timer, grace;
        let preferredPending = true, backup = null;
        function finish(value) {
            clearTimeout(timer);
            clearTimeout(grace);
            controller.abort('rte-proxy-selected');
            resolve({ value, failed });
        }
        function release() {
            preferredPending = false;
            if (backup !== null) finish(backup);
        }
        function schedule() {
            if (controller.signal.aborted || backup !== null || timer !== undefined) return;
            if (next === servers.length) {
                if (!active) finish(null);
            } else if (active < limit) timer = setTimeout(start, 100);
        }
        async function start() {
            timer = undefined;
            const index = next++;
            active++;
            schedule();
            let value = null;
            try { value = await probe(servers[index], controller.signal, index); } catch (_) {}
            if (controller.signal.aborted) return;
            active--;
            if (value != null) {
                if (index === 0 || !preferredPending) return finish(value);
                if (backup === null) backup = value;
                clearTimeout(timer);
                return;
            }
            failed++;
            if (index === 0) release();
            schedule();
        }
        if (!servers.length) return finish(null);
        if (!manual) grace = setTimeout(release, 350);
        start();
    });
}

// Best variant of a master playlist as Twitch names it ("1440p60", "1080p"), or null.
function maxQualityOf(master) {
    let best = null;
    for (const m of master.matchAll(/#EXT-X-STREAM-INF:([^\n]*)/g)) {
        const res = m[1].match(/RESOLUTION=\d+x(\d+)/);
        if (!res) continue; // audio only
        const h = parseInt(res[1], 10);
        const fps = parseFloat((m[1].match(/FRAME-RATE=([\d.]+)/) || [])[1]) || 0;
        if (!best || h > best.h || (h === best.h && fps > best.fps)) best = { h, fps };
    }
    return best ? best.h + 'p' + (best.fps >= 50 ? Math.round(best.fps) : '') : null;
}

// Health check as playback does it: the channel's master playlist through the
// provider. A bare ping lies (PerfProd sits behind Cloudflare, which answers
// even when the origin is dead). Only allowlisted direct ReYohoho routes
// receive the optional account header during checks.
// Resolves { ok, ms, country, quality } or { ok: false, code }.
async function checkProxyProvider(provider, channel = PROVIDER_CHECK_CHANNEL, authToken = '', signal) {
    const url = provider.live
        ? provider.live.replace('{channel}', channel)
        : provider.base + 'https://usher.ttvnw.net/api/channel/hls/' + channel + '.m3u8?allow_source=true&allow_audio_only=true&fast_bread=true';
    const headers = authToken && canSendTwitchAuth(provider.base) ? { 'X-Auth-Token': authToken } : {};
    const started = Date.now();
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort(signal.reason);
    if (signal?.aborted) return { ok: false, code: 'cancelled' };
    signal?.addEventListener('abort', cancel, { once: true });
    const tid = setTimeout(() => ctrl.abort(), PROVIDER_CHECK_TIMEOUT);
    // Firefox MV2 content scripts get a NetworkError for hosts outside the manifest
    // permissions (even with CORS *); content.fetch sends it as the page, like Chrome.
    const pageFetch = typeof content === 'object' && content && typeof content.fetch === 'function'
        ? (u, o) => content.fetch(u, o) : fetch;
    try {
        const res = await pageFetch(url, { cache: 'no-store', headers, redirect: provider.base ? 'error' : 'follow', signal: ctrl.signal });
        const text = res.ok && validRelayResponse(provider.base, res) ? await res.text() : '';
        if (!text.startsWith('#EXTM3U') || !text.includes('#EXT-X-STREAM-INF:')) return { ok: false, code: res.status };
        // v2 master: "USER-COUNTRY",VALUE="NL"; v1: USER-COUNTRY="NL"
        const m = text.match(/USER-COUNTRY(?:",VALUE=|=)"([A-Z]{2})"/);
        return { ok: true, ms: Date.now() - started, country: m ? m[1] : null, quality: maxQualityOf(text) };
    } catch (e) {
        return { ok: false, code: signal?.aborted ? 'cancelled' : 0, timeout: ctrl.signal.aborted && !signal?.aborted };
    } finally {
        clearTimeout(tid);
        signal?.removeEventListener('abort', cancel);
    }
}

const TEST_MODE_PARAM = "&proxymode=adblock";

// Sponsor block (shown at the top of the settings panel)
// Gated behind a backend toggle: GET {ad_enabled: bool}. On timeout, network
// error or `false` the sponsor block stays hidden (fail-closed); only an
// explicit `true` reveals it.
const TUBERNET_AD_ENABLED_URL = 'https://ext.rte.net.ru:8443/api/tubernet/ad-enabled';
const TUBERNET_AD_FETCH_TIMEOUT = 4000;

// Resolve whether the Tubernet sponsor block should be shown. Returns false on
// any failure (timeout, network error, non-OK status, malformed body) so a
// flaky/unreachable backend never surfaces the sponsor block.
async function fetchTubernetAdEnabled() {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), TUBERNET_AD_FETCH_TIMEOUT);
    try {
        const res = await fetch(TUBERNET_AD_ENABLED_URL, {
            method: 'GET',
            cache: 'no-store',
            mode: 'cors',
            signal: ctrl.signal
        });
        if (!res.ok) {
            console.warn(`[ReYohoho] tubernet ad-enabled -> HTTP ${res.status}`);
            return false;
        }
        const data = await res.json();
        return data?.ad_enabled === true;
    } catch (e) {
        console.warn('[ReYohoho] tubernet ad-enabled fetch failed:', e.name || e.message);
        return false;
    } finally {
        clearTimeout(tid);
    }
}

const SPONSOR_NAME = 'ТУБЕРНЕТ';
const SPONSOR_DESC = 'Доступ к любимым сервисам';
const SPONSOR_URL_CHROMIUM = 'https://chromewebstore.google.com/detail/%D1%82%D1%83%D0%B1%D0%B5%D1%80%D0%BD%D0%B5%D1%82-%D0%B4%D0%BE%D1%81%D1%82%D1%83%D0%BF-%D0%BA-%D0%BB%D1%8E%D0%B1%D0%B8%D0%BC%D1%8B%D0%BC/gbecllcmfddeffkfmjlndaokefpaehie';
const SPONSOR_URL_FIREFOX = 'https://addons.mozilla.org/ru/firefox/addon/tubernet/';

// Pick the sponsor link for the current browser. In the userscript build the
// same bundle runs on both Chromium and Firefox, so we detect at runtime.
function getSponsorUrl() {
    try {
        const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
        const isFirefox = /firefox/i.test(ua) || (typeof InstallTrigger !== 'undefined');
        return isFirefox ? SPONSOR_URL_FIREFOX : SPONSOR_URL_CHROMIUM;
    } catch (e) {
        return SPONSOR_URL_CHROMIUM;
    }
}

// True when running inside a browser extension that exposes runtime.getURL.
// Used to load packaged (CSP-safe) resources; false in the userscript build.
function hasExtensionRuntime() {
    try {
        const api = (typeof browser !== 'undefined' && browser.runtime) ? browser.runtime
            : (typeof chrome !== 'undefined' && chrome.runtime) ? chrome.runtime
            : null;
        return !!(api && typeof api.getURL === 'function');
    } catch (e) {
        return false;
    }
}

// Resolve the sponsor icon. In the extensions we load it as a packaged
// web-accessible resource via runtime.getURL — Firefox enforces the page's
// CSP on content-script-injected <img>, which blocks data: URIs, but allows
// the extension's own moz-extension:// resources. The data URI is kept as a
// fallback for the userscript build (no extension API available).
function getSponsorIcon() {
    try {
        const api = (typeof browser !== 'undefined' && browser.runtime) ? browser.runtime
            : (typeof chrome !== 'undefined' && chrome.runtime) ? chrome.runtime
            : null;
        if (api && typeof api.getURL === 'function') {
            return api.getURL('static/tubernet.png');
        }
    } catch (e) { /* fall through to data URI */ }
    return SPONSOR_ICON;
}

// Decode a data: URI into a Blob (used to bypass CSP in the userscript build).
function dataUriToBlob(dataUri) {
    const comma = dataUri.indexOf(',');
    const meta = dataUri.slice(0, comma);
    const b64 = dataUri.slice(comma + 1);
    const mimeMatch = meta.match(/data:([^;]+)/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

// In the userscript build the sponsor icon falls back to a data: URI, which
// Firefox blocks via the page CSP for content-injected <img>. Painting the
// decoded bitmap onto a <canvas> sidesteps img-src entirely, so swap the
// <img> for a <canvas> when no extension runtime is available.
function renderSponsorIconFallback(rootEl) {
    if (!rootEl || hasExtensionRuntime()) return;
    const img = rootEl.querySelector('.reyohoho-sponsor-icon');
    if (!img || typeof createImageBitmap !== 'function') return;
    try {
        const blob = dataUriToBlob(SPONSOR_ICON);
        createImageBitmap(blob).then((bmp) => {
            const canvas = document.createElement('canvas');
            canvas.width = bmp.width;
            canvas.height = bmp.height;
            canvas.className = img.className;
            const ctx = canvas.getContext('2d');
            if (ctx) ctx.drawImage(bmp, 0, 0);
            if (img.parentNode) img.parentNode.replaceChild(canvas, img);
        }).catch(() => { /* leave the (broken) img in place */ });
    } catch (e) { /* ignore */ }
}
const SPONSOR_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAA3NCSVQICAjb4U/gAAADAFBMVEVHcEwuvMK6K57KN63QObJhJk4ppKsvCgU7CTwfAABbV4suwsO7PbQhcHjyO7/DLZ2sLpiKQaOGY8XsOLffNbAw1dLJKp4rusRhSpEttr4iAwAAAAAyOIbsOLeeKo9hVI4vx8mNQqSdR7NJE2splJEtscgu09ItzM0txcexN6Yu0dAtg53MM6sunLbZPb5QlM2IWr12XraeV8bfObeVU7wrs8jpOLjnNrUx3dgx3tgrytCzVc3BR8Msuc/5Orw6lb4v0s8lSXststDxOr7aOLYvna3tPcPlNLMu1tX0NrhodcJzbsJ0bcI0o8qRU7uSWsLcP8EzosWASaU0nsN2ab8ssct+T6urSLwqx9IxfoAvlq/EScYqxc5HhLMrzNEtrsDkN7Z5cchTh8PaQ8o4nsjWRMkqrr8t09QyoMJ3a8TvObzxOLxHjsJcgcYx3tgryNhSiMUu1dQmmaAw2tayR7stzc4/iLOuR7nfP8IqydGUADpzhNTrRtSLbM+ZatRqbLmEacguqsmzS8CmUMAousuyUMavUMXmPsMt0NBDkMP1P8kszdTmP8b21rn2PL/2Or0t1tP3ObkqytMu2NQowNH2Ororz9Mt0dJHiMQv3Nkt09NUfcIpts8pw9P8Obwsrc0u2tdddsEsp8ooutD4PcQpuNCDXcB6YsBvacApsM0pxtIovc/rP8M0mcc/jsVPgcLSRMcps84x39oovtH7PcbdQsXzPcE6ncs7ksWLWL9Ci8RncMIpwtLDScYwpMqhVcYx4dsx2dIr0dWwSsOlTcI3lcUxnchXesEvoMjvPcArzdJOisbXRMa7ScSQXcZ8aMWVWcStUcYpx9Iqzde3TsdClcneR9Ax5N0zqc90ZsDjQsbMRcbJR8diesUt1NMu19fzOr2YU8FqbcBkccGfUcJtcsfmQMS+Tskr09lAmsrvQMeKXsWXVMFzbMRXgsY5o8/tRdToRdCNcNWQVsBLhMNidMIpyNOqVstJj8hKhcOZWcfGTMtdm9tui9jMT9FHcExjmNt0AAABAHRSTlMAWDBSXgEmCg4GAk5bE+44KzL+tGizIm8hRAQCGb8bBG8/WRcah9GEeUqLK0FbrNOLXs16eLenjtD7wf284f1qqBf95XM9xYDZ+5l8yeSo25e1Nqdry0iG1wtH1LBJyWvOtIjg0sad7nzm1Nmp+uzy0PQexZygUma37RT17efyRbft6++m6O3p7pHx8+v///////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////8A4wz1XAAAB1ZJREFUWIWdVwdYU0kQXqQkQUGK0gQUBBURC2JDPXs9e++9dz379V6/5BFKDCQQJagQiiQYFJFIrBQRQhOVEAsioCIWrHffzb60FxLK3Xxf8t7uzL9v5t+ZLQi1JIx+E+cc3rh8+fJR+xd727do1oJ0nvPr4ztl+XfvXawpKSkpGvlWFhh0tN1o+jBVXd2ds/ln1PiioiLZo6eFHwpmD2oXvKcjU5r4GOPvfaypqRkJX5fJCgsLC+odbt36vG380GhmTmLinbNlZ9aPWuzt5eW1yDto1myAnwf8s+qdB1uHm7M+k+YkPk4829+PZqCYN9Dh1K2K6jfX8wbQW8E7RoercnLqJliYUnrNeHbh+PO8d7VjWoLTbENU0hyhbb+WDFxmVD7PKy1tGGJa7ckKYTGlwoktO2htvfL5u9LarNujTWmdVOGAt20tQjzG3IYTt2PG76YZaeisECZT6NE63HKpi/2O0phUka8r2e5urdd9Bv4L+7eOhxFQN+QcJxodHKBxSKfxwPihbeHVwiD/J/UO3txL19clGgiY3D48yL4+qyKeRCqJrroxQ8JZLNt2on18x/MTFLkRkcpLZto+j5BwFcuYWFOybkD6bZ6Iz87lRBJchqazMwSQ1qU98EGVeaUwgCSBHOALbfc2YHBCO+D2WytT8mqzYuIk4EGkUqyNwA470KFt/KzTb6KOgQPjY/kJ7Ah5JBdmlRTHkPB2zMC8+mcPo14np83chtCSJuBQ0FergilI69wWfmBBxYXrKRnp83FjRVNuJIdA6IANbllABG0xQJtdX/HgeMqx0rm45SaHCMABf64zbnpADkxpHe9VcPLUg+NRx5Jnks3gJnYER4zQVMUqdQSqaHfL5ph+5iCdsHj7zfpw/hQQ+D4j3R+rnIsBz+2DVkewI6Ec8BwYJ+GUtLq6xjJYWC+WXJbdB/xDCODcBqxaXQwUckYgxpEjEVX+ZBkwjapomDDxMV7XL968efnK0/MnKy7gAJKAQZ8VbJhDTjnU85+5EQIzvAyHG2XhFCFe2OHzNy9fvnL/1UkgMCol+eqNE0NGZ/JxFpJltKJYHtoboTXGkzhYiBd2Df4Rxr+5DgFcy4rnxZFZrBxBcvFEToxFyDacKfU0wE8Uwsp+9sxd7D7+PhAA+OSkGydSebGZCqgCsRW2W1Ylx+UwLZzJ7EbFd0nD+HyIH/AQ/6nTQMD75KvXsmJS40T8plyOpgiswINe6gEM/E+TSnEAdwH/SIt/nXEOHIjnicISIAN6qC3HCZTEVJwGhgP42ds5OTl5OtF+uPLovgafQuLBAShDjriPxpIeqRvAjTqCJbK0hrxyL9LjgQAIIJ4XG5aQy+2hNexZpcQhNPdAK4u1eEwgEKBhgNsRdddYWFUpQ7tiDlhSU7vJj2T8D45fhwwiAyAd2Gyjt3AVENkwjdtDmEITq4mf7JUWn3EOHDgRDw6EFVNNenAJLiSSIyRS890YexSkjT8j+arGAQl/FdWqq5K4BBk9OFolHGYAp5V1Ag4LcQFp8JhB7EBTb6rdXoLgjiOXZOZ2ar99mTn8fTgJ+Rf1WoOHACAH+PKOFLueXIKowi8wDUI9i9YWL1zg4VlfAfn7HvgDPBmASMJXyMfp7ZAzDEBuTXhb1JfjnDL1BrOomvy8Dh8ryUxgCxBlgKlKQkx6ZBHNUm3T9m9cTz6+c0PTgf30+UlJWd/PJPFhCraSejTpKQYK1K8W/ZlpduRbt6/IDZ72ci38b0iv3YeysraguVDFUATs3Coqh30FRKhmc3WMZkrJfYH2YjDJ4kv1cXAL/HDdLoQqliTgKqRwaCkgiHJ/jTPRLCnemTq8MMfNQS+/xQ/9WYzH01RxD0MHxMO1DUc4HP4BE4oXJuuBL3G2Wg4YoNXaxOEADL+P6Fxi7yZ3S01ZeKpUUuFh9XvgN3iFZ3xap2N7mQRSMJczwp2CR71CidDh+uYwVk6OijzfjQwkWfi0Uq/0lYjCFPJdDCq+D5dQllN7pqlUa/5yQox/9uPWgr9ddFwtRQtFkkx5MBWOJl2CMqAyAjs8y5aGjpYdwpjpX1LWSEsUJ5E8MagBNA7wguEGXWgKbK92jeQh9+u1lH7r7nSJqNjMwJZeThC/7dKtKzrpB0UAabyg2Z1gUlixlUGHVXmoQCkwPlFZvKAji8ZORv2+uw3oQ2aXsrMJsauRXefJDMDnl41qrvAxbI4tBzy3Y3MrUvwa8X768ZBJpVpcR3Czs7PFpvGQy2vOwIZY84u3abW1VS+xMjtbILYyrQexw/iSoreyIIax0myJHE6nUAFuxjq9jPoI1zxZYb3DjAUulG4fsyGZxQo4FxAGFWVK5v38VlZY4AAXtMqde3b8PmbMat9NC3mxfAmsSIqIqrGtfl4tiwIL8A3vQiW+YKU33I6JSeXxRLESCZt9wKZtOBabgVurqyvVA9zIghtOKnZhiXP70GqhD5q+Jy+vtLaB9CBu9E8BS/8LXOuJ/8qAgICDk3zaNv3/8i++K68pJyXuQAAAAABJRU5ErkJggg==';

const MODES = {
    OLD: 'old',      // Макс 1440p (возможна реклама)
    TEST: 'test'     // Макс 1080p (возможно без рекламы)
};

const PROXY_CHECK_TIMEOUT = 3000;
const CHECK_INTERVAL = 5000;

const RUSSIA_ONLY_ENDPOINT_PATH = 'russia-only-channels';
const RUSSIA_ONLY_STORAGE_KEY = 'russiaOnlyChannels';
const RUSSIA_ONLY_LS_KEY = 'reyohoho_russia_only_channels';
const RUSSIA_ONLY_FETCH_INTERVAL = 5 * 60 * 1000; // 5 минут
const RUSSIA_ONLY_FETCH_TIMEOUT = 4000;

const NON_CHANNEL_PATHS = new Set(['directory', 'videos', 'settings', 'search', 'inventory', 'drops', 'subscriptions',
    'wallet', 'friends', 'downloads', 'turbo', 'p', 'jobs', 'store', 'prime', 'messages', 'following', 'u', 'login', 'signup',
    'clip', 'clips', 'moderator', 'popout', 'embed', 'collections', 'team', 'teams', 'creatorcamp']);
function channelFromUrl(url) {
    try {
        const page = new URL(url);
        if (page.hostname === 'player.twitch.tv') {
            const channel = page.searchParams.get('channel') || '';
            return /^[a-z0-9_]{2,25}$/i.test(channel) ? channel.toLowerCase() : null;
        }
        if (!['www.twitch.tv', 'twitch.tv', 'dashboard.twitch.tv'].includes(page.hostname)) return null;
        const match = page.pathname.match(/^\/(?:popout\/|moderator\/)?([a-z0-9_]{2,25})(?:\/(?:chat|stream-manager))?\/?$/i);
        const login = match?.[1].toLowerCase();
        return login && !NON_CHANNEL_PATHS.has(login) ? login : null;
    } catch (_) { return null; }
}

function extractTwitchChannelFromUsherUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const m = url.match(/usher\.ttvnw\.net\/api\/(?:v[12]\/)?channel\/hls\/([^\/.?&#]+)\.m3u8/i);
    return m ? m[1].toLowerCase() : null;
}

async function fetchRussiaOnlyChannels(servers) {
    if (!Array.isArray(servers) || !servers.length) return null;
    const result = await firstWorkingRoute(servers, async (base, signal, index) => {
        const ctrl = new AbortController();
        const abort = () => ctrl.abort(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        const tid = setTimeout(() => ctrl.abort(), index ? 1500 : RUSSIA_ONLY_FETCH_TIMEOUT);
        try {
            const response = await fetch(base + RUSSIA_ONLY_ENDPOINT_PATH, {
                cache: 'no-store', mode: 'cors', signal: ctrl.signal
            });
            if (!response.ok || !validRelayResponse(base, response)) return null;
            const data = await response.json();
            if (!Array.isArray(data?.channels)) return null;
            return data.channels.map(c => String(c || '').toLowerCase().trim()).filter(Boolean);
        } finally {
            clearTimeout(tid);
            signal.removeEventListener('abort', abort);
        }
    });
    return result.value;
}

// IRC chat WebSocket proxy
const IRC_PROXY_HOST = 'https://ext.rte.net.ru:8443';
const IRC_PROXY_TARGET_URL = 'wss://ext.rte.net.ru:8443/tw-irc-proxy';
const IRC_PROXY_SOURCE_PREFIX = 'wss://irc-ws.chat.twitch.tv';
const IRC_PROXY_CHECK_INTERVAL = 30000; // 30 seconds
const IRC_PROXY_CHECK_TIMEOUT = 3000;





let userscriptRoutes;

(function () {
    'use strict';

    // ============================================
    // PROXY CONFIGURATION
    // ============================================
    function readRussiaOnlySync() {
        try {
            const raw = localStorage.getItem(RUSSIA_ONLY_LS_KEY);
            if (!raw) return new Set();
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return new Set();
            return new Set(arr.map(c => String(c || '').toLowerCase()).filter(Boolean));
        } catch (e) {
            return new Set();
        }
    }

    let RUSSIA_ONLY_CHANNELS = readRussiaOnlySync();
    console.log(`[ReYohoho] russia-only loaded from localStorage: ${RUSSIA_ONLY_CHANNELS.size}`);

    function isRussiaOnlyUsherUrlLocal(url) {
        if (!url || typeof url !== 'string' || RUSSIA_ONLY_CHANNELS.size === 0) return false;
        const m = url.match(/usher\.ttvnw\.net\/api\/v[12]\/channel\/hls\/([^\/.?&#]+)\.m3u8/i);
        if (!m) return false;
        return RUSSIA_ONLY_CHANNELS.has(m[1].toLowerCase());
    }

    async function refreshRussiaOnlyFromBackend() {
        const last = localStorage.getItem('reyohoho_last_available_proxy');
        const arr = await fetchRussiaOnlyChannels(proxyServersFor(getProxyProvider('auto'), last));
        if (!arr) return false;
        try { localStorage.setItem(RUSSIA_ONLY_LS_KEY, JSON.stringify(arr)); } catch (_) {}
        RUSSIA_ONLY_CHANNELS = new Set(arr);
        return true;
    }

    refreshRussiaOnlyFromBackend();
    setInterval(refreshRussiaOnlyFromBackend, RUSSIA_ONLY_FETCH_INTERVAL);

    // Get saved settings from localStorage
    const extensionEnabled = localStorage.getItem('reyohoho_enabled') !== 'false'; // Default true
    // Provider picked in the panel. `live` = third-party URL
    // template for live playlists; `base` = preferred ReYohoho server.
    const savedProvider = (() => {
        try { return JSON.parse(localStorage.getItem('reyohoho_proxy_provider') || 'null') || {}; } catch (e) { return {}; }
    })();
    const picked = getProxyProvider(savedProvider.id);
    // Only the preference is shared across tabs. Never read a different tab's active route.
    const savedRoute = sessionStorage.getItem('reyohoho_proxy_url');
    let proxyRoute = picked.base || (savedRoute === '' || PROXY_SERVERS.includes(savedRoute) ? savedRoute : PROXY_SERVERS[0]);
    let liveRoute = picked.live || '';
    let defaultRoute = null;

    function liveChannelOf(url) {
        const m = typeof url === 'string' && url.match(/^https:\/\/usher\.ttvnw\.net\/api\/(?:v2\/)?channel\/hls\/([^\/.?&#]+)\.m3u8/i);
        return m ? m[1].toLowerCase() : null;
    }
    // Hide audio_only: sync key `reyohoho_hide_audio_only` is what the UI
    // writes before reload. The userscript storage adapter also keeps
    // `reyohoho_hideAudioOnlyEnabled` (JSON). Content script may migrate JSON
    // → sync after this header starts, so never cache a single parse-time
    // boolean — re-read on each usher rewrite and when patching Workers.
    function getHideAudioOnly() {
        try {
            const sync = localStorage.getItem('reyohoho_hide_audio_only');
            if (sync === 'true') return true;
            if (sync === 'false') return false;
            const jsonRaw = localStorage.getItem('reyohoho_hideAudioOnlyEnabled');
            if (jsonRaw != null) {
                const v = JSON.parse(jsonRaw);
                if (v === true) {
                    try {
                        localStorage.setItem('reyohoho_hide_audio_only', 'true');
                    } catch (e) { }
                    return true;
                }
                if (v === false) {
                    try {
                        localStorage.setItem('reyohoho_hide_audio_only', 'false');
                    } catch (e) { }
                    return false;
                }
            }
        } catch (e) { }
        return false;
    }

    // Get auth token from cookies
    function getAuthToken(base = proxyRoute) {
        if (!canSendTwitchAuth(base)) return "";
        const cookies = document.cookie.split(';');
        for (let cookie of cookies) {
            const [name, value] = cookie.trim().split('=');
            if (name === 'auth-token') {
                return decodeURIComponent(value);
            }
        }
        return '';
    }

    // Build full proxy URL
    function buildProxyUrl(originalUrl) {
        const liveChannel = liveRoute && liveChannelOf(originalUrl);
        if (liveChannel) return liveRoute.replace('{channel}', liveChannel);
        if (!proxyRoute) return originalUrl;
        let result = proxyRoute + originalUrl;
        const authToken = getAuthToken();
        if (authToken) {
            result += (originalUrl.includes('?') ? '&' : '?') + 'auth=' + encodeURIComponent(authToken);
        }
        if (getHideAudioOnly()) {
            result += (result.includes('?') ? '&' : '?') + 'hide_audio_only=true';
        }
        return result;
    }

    // ============================================
    // WORKER INTERCEPTION (CRITICAL!)
    // ============================================
    // A worker can start while the initial transfer is still being verified.
    // Send only provider IDs. A message must never supply a destination for an account token.
    const workerRoutes = PROXY_PROVIDERS.map(({ id, base, live }) => ({ id, base, live, auth: canSendTwitchAuth(base) }));
    const originalWorker = window.Worker;
    const routeWorkers = new Set();
    window.Worker = function (scriptURL, options) {
        if (!new.target) throw new TypeError('Worker requires new');
        // Skip disabled and module workers: this bootstrap uses classic importScripts.
        if (!extensionEnabled || options?.type === 'module') {
            return Reflect.construct(originalWorker, [scriptURL, options], new.target);
        }

        console.log('[ReYohoho] Intercepting Worker creation:', scriptURL);

        if (typeof scriptURL === 'string' && scriptURL.startsWith('blob:')) {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', scriptURL, false);
            xhr.send();

            let workerCode = xhr.responseText;

            // Inject proxy code into worker
            // Re-read auth token at Worker creation time (may have changed since page load)
            const authTokenNow = getAuthToken();
            const hideAudioOnlyForWorker = getHideAudioOnly();

            const russiaOnlyJsonLiteral = JSON.stringify(Array.from(RUSSIA_ONLY_CHANNELS));

            const proxyCode = (window.__rteDiagnosticWorkerSource || '') + `
                (function() {
                    const routes = ${JSON.stringify(workerRoutes)};
                    let PROXY_URL = ${JSON.stringify(proxyRoute)};
                    const AUTH_TOKEN = ${JSON.stringify(authTokenNow)};
                    let allowAuth = !!routes.find(route => route.base === PROXY_URL)?.auth;
                    const HIDE_AUDIO_ONLY = ${hideAudioOnlyForWorker ? 'true' : 'false'};
                    const RUSSIA_ONLY = new Set(${russiaOnlyJsonLiteral});
                    let LIVE_TEMPLATE = ${JSON.stringify(liveRoute)};
                    self.addEventListener('message', event => {
                        if (event.data?.type !== 'reyohoho-initial-route') return;
                        event.stopImmediatePropagation();
                        const route = routes.find(p => p.id === event.data.provider);
                        const live = routes.find(p => p.id === event.data.live);
                        PROXY_URL = route?.base || '';
                        LIVE_TEMPLATE = live?.live || '';
                        allowAuth = !!route?.auth;
                    });

                    function isRussiaOnlyUsher(url) {
                        if (typeof url !== 'string') return false;
                        const m = url.match(/usher\\.ttvnw\\.net\\/api\\/v[12]\\/channel\\/hls\\/([^\\/.?&#]+)\\.m3u8/i);
                        if (!m) return false;
                        return RUSSIA_ONLY.has(m[1].toLowerCase());
                    }

                    function replaceUrl(url) {
                        if (typeof url === 'string' && url.startsWith('https://usher.ttvnw.net/')) {
                            if (isRussiaOnlyUsher(url)) {
                                console.log('[ReYohoho Worker] Russia-only channel, bypassing proxy:', url.substring(0, 60) + '...');
                                return url;
                            }
                            const live = LIVE_TEMPLATE && url.match(/^https:\\/\\/usher\\.ttvnw\\.net\\/api\\/(?:v2\\/)?channel\\/hls\\/([^\\/.?&#]+)\\.m3u8/i);
                            if (live) {
                                try { self.postMessage({ type: 'reyohoho-intercept', time: Date.now() }); } catch(e) {}
                                return LIVE_TEMPLATE.replace('{channel}', live[1].toLowerCase());
                            }
                            if (!PROXY_URL) return url; // no proxy answered: Twitch directly
                            let newUrl = PROXY_URL + url;
                            // Add auth token if available
                            if (allowAuth && AUTH_TOKEN) {
                                newUrl += (url.includes('?') ? '&' : '?') + 'auth=' + encodeURIComponent(AUTH_TOKEN);
                            }
                            if (HIDE_AUDIO_ONLY) {
                                newUrl += (newUrl.includes('?') ? '&' : '?') + 'hide_audio_only=true';
                            }
                            console.log('[ReYohoho Worker] Redirecting:', url.substring(0, 60) + '...');
                            // Notify main thread about intercept
                            try { self.postMessage({ type: 'reyohoho-intercept', time: Date.now() }); } catch(e) {}
                            return newUrl;
                        }
                        return url;
                    }
                    
                    const originalFetch = self.fetch;
                    self.fetch = function(...args) {
                        let url = args[0];
                        if (typeof url === 'string') {
                            args[0] = replaceUrl(url);
                        } else if (url instanceof Request) {
                            if (url.url.startsWith('https://usher.ttvnw.net/')) {
                                const newUrl = replaceUrl(url.url);
                                args[0] = new Request(newUrl, url);
                            }
                        }
                        return originalFetch.apply(this, args);
                    };
                    
                    const originalXHROpen = XMLHttpRequest.prototype.open;
                    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
                        url = replaceUrl(url);
                        return originalXHROpen.call(this, method, url, ...rest);
                    };
                    
                    const originalURL = self.URL;
                    self.URL = function(url, base) {
                        if (typeof url === 'string') {
                            url = replaceUrl(url);
                        }
                        return new originalURL(url, base);
                    };
                    Object.setPrototypeOf(self.URL, originalURL);
                    Object.defineProperty(self.URL, 'prototype', {
                        value: originalURL.prototype,
                        writable: false
                    });
                    
                    console.log('[ReYohoho Worker] Proxy hooks installed');
                })();
            `;

            const patched = createWorkerScriptURL(workerCode, proxyCode);
            let worker;
            try { worker = Reflect.construct(originalWorker, [patched.url, options], new.target); }
            catch (error) { patched.revoke(); throw error; }
            worker.addEventListener('message', patched.revoke, { once: true });
            worker.addEventListener('error', patched.revoke, { once: true });
            const reference = typeof WeakRef === 'function' ? new WeakRef(worker) : { deref: () => worker };
            routeWorkers.add(reference);
            worker.addEventListener('error', () => routeWorkers.delete(reference), { once: true });
            const terminate = worker.terminate;
            worker.terminate = function () { routeWorkers.delete(reference); patched.revoke(); return terminate.call(this); };

            console.log('[ReYohoho] Created patched worker with proxy hooks');

            // Listen for intercept messages from worker
            worker.addEventListener('message', function (e) {
                if (e.data && e.data.type === 'reyohoho-intercept') {
                    notifyIntercept();
                }
            });

            return worker;
        }

        return Reflect.construct(originalWorker, [scriptURL, options], new.target);
    };

    // Keep our proxy wrapper in VAFT's compatible constructor chain.
    Object.setPrototypeOf(window.Worker, originalWorker);
    window.Worker.prototype = originalWorker.prototype;
    Object.defineProperty(window.Worker, 'toString', { value: () => 'function Worker() { [native code] }' });

    // ============================================
    // INTERCEPT NOTIFICATION
    // ============================================
    function notifyIntercept() {
        try {
            localStorage.setItem('reyohoho_last_intercept', Date.now().toString());
            window.dispatchEvent(new CustomEvent('reyohoho-proxy-intercept'));
        } catch (e) { }
    }

    // ============================================
    // MAIN THREAD INTERCEPTION
    // ============================================
    const originalFetch = window.fetch;
    window.fetch = function (...args) {
        if (!extensionEnabled) {
            return originalFetch.apply(this, args);
        }
        let url = args[0];
        // startsWith, not includes: a URL already pointing at a proxy (or a
        // provider health check) must not be proxied a second time.
        if (typeof url === 'string' && url.startsWith('https://usher.ttvnw.net/')) {
            if (isRussiaOnlyUsherUrlLocal(url)) {
                console.log('[ReYohoho] Russia-only channel, bypassing proxy (fetch):', url.substring(0, 60) + '...');
            } else {
                args[0] = buildProxyUrl(url);
                console.log('[ReYohoho] Intercepting fetch:', url.substring(0, 60) + '...');
                notifyIntercept();
            }
        } else if (url instanceof Request && url.url.startsWith('https://usher.ttvnw.net/')) {
            if (isRussiaOnlyUsherUrlLocal(url.url)) {
                console.log('[ReYohoho] Russia-only channel, bypassing proxy (Request):', url.url.substring(0, 60) + '...');
            } else {
                const newUrl = buildProxyUrl(url.url);
                args[0] = new Request(newUrl, url);
                console.log('[ReYohoho] Intercepting Request:', url.url.substring(0, 60) + '...');
                notifyIntercept();
            }
        }
        return originalFetch.apply(this, args);
    };

    const originalXHROpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        if (extensionEnabled && typeof url === 'string' && url.startsWith('https://usher.ttvnw.net/')) {
            if (isRussiaOnlyUsherUrlLocal(url)) {
                console.log('[ReYohoho] Russia-only channel, bypassing proxy (XHR):', url.substring(0, 60) + '...');
            } else {
                url = buildProxyUrl(url);
                console.log('[ReYohoho] Intercepting XHR:', url.substring(0, 60) + '...');
                notifyIntercept();
            }
        }
        return originalXHROpen.call(this, method, url, ...rest);
    };

    console.log('[ReYohoho] Proxy userscript loaded (proxy: ' + (proxyRoute || 'direct') + ', live: ' + (liveRoute || '-') + ', enabled: ' + extensionEnabled + ', hideAudioOnly: ' + getHideAudioOnly() + ')');

    // ============================================
    // STORAGE ADAPTER (for UI compatibility)
    // ============================================
    const storage = {
        async get(keys) {
            const result = {};
            for (const key of (Array.isArray(keys) ? keys : [keys])) {
                const value = localStorage.getItem('reyohoho_' + key);
                result[key] = value ? JSON.parse(value) : null;
            }
            return result;
        },
        async set(data) {
            for (const [key, value] of Object.entries(data)) {
                localStorage.setItem('reyohoho_' + key, JSON.stringify(value));
            }
        }
    };

    window.__REYOHOHO_USERSCRIPT__ = true;
    window.__REYOHOHO_STORAGE__ = storage;

    function setRoute(base, live) {
        proxyRoute = base;
        liveRoute = live?.live || '';
        const message = { type: 'reyohoho-initial-route', provider: workerRoutes.find(p => p.base === base)?.id, live: live?.id };
        for (const reference of routeWorkers) {
            const worker = reference.deref();
            if (!worker) { routeWorkers.delete(reference); continue; }
            try { worker.postMessage(message); } catch (_) { routeWorkers.delete(reference); }
        }
        sessionStorage.setItem('reyohoho_proxy_url', proxyRoute);
    }

    userscriptRoutes = {
        status(channel) {
            const status = !extensionEnabled ? 'disabled' : !defaultRoute ? 'checking' : proxyRoute || liveRoute ? 'active' : 'direct';
            return { status, proxyUrl: proxyRoute, suggested: bestChannelRoute(channel, proxyRoute, true), live: PROXY_PROVIDERS.find(p => p.live === liveRoute)?.id,
                directChannel: RUSSIA_ONLY_CHANNELS.has(channel), check: globalThis.__rteDiagnostics?.proxyCheck };
        },
        save(provider) {
            if (provider.base) sessionStorage.setItem('reyohoho_proxy_url', provider.base);
            else sessionStorage.removeItem('reyohoho_proxy_url');
        },
        leave() {
            if (defaultRoute && picked.id === 'auto') setRoute(defaultRoute.base, defaultRoute.live);
        },
        async handle({ type, id, channel, force }) {
            if (!extensionEnabled || channel !== channelFromUrl(location.href) || RUSSIA_ONLY_CHANNELS.has(channel)) return null;
            if (type === 'measureProvider') {
                const provider = getProxyProvider(id);
                if (provider.id === 'auto') return null;
                return measureProvider(provider, channel, () => getAuthToken(provider.base), force);
            }
            if (type !== 'applyChannelAuto' || !defaultRoute || picked.id !== 'auto') return null;
            const best = await confirmChannelRoute(channel, proxyRoute);
            if (channel !== channelFromUrl(location.href)) return null;
            if (best && (proxyRoute !== best || liveRoute)) setRoute(best, null);
            if (!best && proxyRoute !== defaultRoute.base) setRoute(defaultRoute.base, defaultRoute.live);
            return best;
        }
    };

    // Pick the route as the extension backgrounds do (proxy-checker.js):
    // the picked ReYohoho server or the next usable one, a third-party one for
    // live when the picked one answers or no ReYohoho server does, else Twitch.
    (async function findBestProxy() {
        if (!extensionEnabled) return;
        await null; // the shared helpers and constants below this header exist after this tick
        const provider = getProxyProvider(savedProvider.id);
        const cachedProxy = localStorage.getItem('reyohoho_last_available_proxy');
        const order = proxyServersFor(provider, cachedProxy);
        const attempt = recordDiagnosticProxyCheck(globalThis.__rteDiagnostics, null, { status: 'checking' });
        let probeResult = { failed: 0 };
        const base = (await findAvailableProxy(order, result => { probeResult = result; }, !!provider.base)) || '';
        const live = await findLiveProvider(provider, base);
        defaultRoute = { base, live };
        setRoute(base, live);
        if (provider.id === 'auto' && base) localStorage.setItem('reyohoho_last_available_proxy', base);
        recordDiagnosticProxyCheck(globalThis.__rteDiagnostics, attempt, { status: base || live ? 'active' : 'direct',
            proxy: base || null, live: live?.id || null, failed: probeResult.failed, candidates: probeResult.candidates, transferFailures: probeResult.transferFailures, changed: false, observe: probeResult.failed > 0 });
        console.log('[ReYohoho] Route: proxy ' + (proxyRoute || 'direct') + ', live ' + (live ? live.id : '-'));
    })();
})();


// ============================================
// ReYohoho Twitch Proxy - IRC WebSocket URL Rewriter
// Runs in page MAIN world before any Twitch script,
// because Chrome's declarativeNetRequest cannot perform
// cross-origin redirects for WebSocket requests.
// ============================================

(function () {
    'use strict';

    const SOURCE_PREFIX = 'wss://irc-ws.chat.twitch.tv';
    const TARGET_URL = 'wss://ext.rte.net.ru:8443/tw-irc-proxy';
    const DROP_EVENT = 'reyohoho-irc-proxy-drop';

    // Opt-out flag: defaults to `true` when missing/unreadable. Used by
    // the master extension switch and the cached availability probe.
    function readOptOutFlag(key) {
        try {
            return localStorage.getItem(key) !== 'false';
        } catch (e) {
            return true;
        }
    }

    // Opt-in flag: only the literal string `'true'` counts as enabled.
    // Used by the IRC-specific user toggle so a fresh install starts
    // with the IRC rewrite OFF until the user explicitly turns it on.
    function readOptInFlag(key) {
        try {
            return localStorage.getItem(key) === 'true';
        } catch (e) {
            return false;
        }
    }

    function isMasterEnabled() {
        return readOptOutFlag('reyohoho_enabled');
    }

    // Re-evaluated for every WebSocket construction so toggling either flag
    // (user setting or cached availability) takes effect on the next
    // (re)connect without a full page reload.
    function shouldRewriteNow() {
        if (!readOptOutFlag('reyohoho_enabled')) return false;
        if (!readOptInFlag('reyohoho_irc_proxy_enabled')) return false;
        if (!readOptOutFlag('reyohoho_irc_proxy_available')) return false;
        return true;
    }

    // If the master switch is off there's nothing to wire up; turning it
    // back on requires a reload (handled by the content script) anyway.
    if (!isMasterEnabled()) {
        return;
    }

    const OriginalWebSocket = window.WebSocket;
    if (!OriginalWebSocket || OriginalWebSocket.__reyohohoPatched) {
        return;
    }

    // Track every IRC WebSocket we've seen (proxied OR direct) so we can
    // close them on demand when the proxy state changes. Twitch's chat
    // client reconnects after a close, and the new socket gets routed
    // based on the freshly-read flags.
    const trackedSockets = new Set();

    function trackIrcSocket(ws) {
        trackedSockets.add(ws);
        const cleanup = () => trackedSockets.delete(ws);
        try {
            ws.addEventListener('close', cleanup);
            ws.addEventListener('error', cleanup);
        } catch (e) {}
    }

    function dropTrackedSockets(reason) {
        if (trackedSockets.size === 0) return;
        const sockets = Array.from(trackedSockets);
        trackedSockets.clear();
        console.log('[ReYohoho] Dropping', sockets.length, 'IRC WebSocket(s) for reconnect (reason:', reason, ')');
        for (const ws of sockets) {
            try {
                // 1000 = normal closure; reason string is ignored by Twitch
                // but useful when watching DevTools.
                ws.close(1000, 'reyohoho-reconnect');
            } catch (e) {}
        }
    }

    // Returns { url, isIrc } describing how the new socket should be opened.
    function resolveTarget(url) {
        try {
            const urlStr = typeof url === 'string' ? url : String(url);
            if (urlStr.indexOf(SOURCE_PREFIX) === 0) {
                if (shouldRewriteNow()) {
                    console.log('[ReYohoho] IRC WS rewrite:', urlStr, '->', TARGET_URL);
                    return { url: TARGET_URL, isIrc: true };
                }
                console.log('[ReYohoho] IRC WS direct (proxy disabled/unavailable):', urlStr);
                return { url: url, isIrc: true };
            }
        } catch (e) {
            console.error('[ReYohoho] IRC WS resolve error:', e);
        }
        return { url: url, isIrc: false };
    }

    function PatchedWebSocket(url, protocols) {
        const target = resolveTarget(url);
        const ws = protocols === undefined
            ? new OriginalWebSocket(target.url)
            : new OriginalWebSocket(target.url, protocols);
        if (target.isIrc) {
            trackIrcSocket(ws);
        }
        return ws;
    }

    PatchedWebSocket.prototype = OriginalWebSocket.prototype;
    PatchedWebSocket.CONNECTING = OriginalWebSocket.CONNECTING;
    PatchedWebSocket.OPEN = OriginalWebSocket.OPEN;
    PatchedWebSocket.CLOSING = OriginalWebSocket.CLOSING;
    PatchedWebSocket.CLOSED = OriginalWebSocket.CLOSED;
    PatchedWebSocket.__reyohohoPatched = true;

    try {
        Object.setPrototypeOf(PatchedWebSocket, OriginalWebSocket);
    } catch (e) {}

    try {
        Object.defineProperty(window, 'WebSocket', {
            value: PatchedWebSocket,
            writable: true,
            configurable: true
        });
    } catch (e) {
        window.WebSocket = PatchedWebSocket;
    }

    // Bridge: the content script (isolated world / userscript MAIN world)
    // dispatches this CustomEvent on `window` whenever the IRC proxy
    // toggle or cached availability changes. We close every tracked
    // IRC socket so Twitch's reconnect logic kicks in and the freshly
    // constructed socket reads the updated flags.
    //
    // Reading `e.detail.reason` is wrapped in try/catch because in
    // Firefox content scripts, the detail object lives in a different
    // security compartment and may throw "Permission denied" if it
    // wasn't `cloneInto()`d before dispatch. Either way we still drop.
    window.addEventListener(DROP_EVENT, (e) => {
        let reason = 'state-change';
        try {
            if (e && e.detail && typeof e.detail.reason === 'string') {
                reason = e.detail.reason;
            }
        } catch (err) {}
        dropTrackedSockets(reason);
    });

    console.log('[ReYohoho] IRC WebSocket wrapper installed');
})();


// General live-player recovery, active with either VAFT or Stable Live.
(function installPlayerRecovery() {
    'use strict';
    function extensionEnabled() {
        try { return localStorage.getItem('reyohoho_enabled') !== 'false'; }
        catch (_) { return false; }
    }
    function enabled() {
        try {
            return extensionEnabled() && (localStorage.getItem('reyohoho_vaft_enabled') === 'true'
                || localStorage.getItem('reyohoho_stable_live') === 'true');
        } catch (_) { return false; }
    }
    // Settings may be restored asynchronously; stay idle until either mode is enabled.
    if (!extensionEnabled() || window.__reyohohoPlayerRecovery) return;
    try {
        const nested = window.frameElement !== null;
        const embed = /^(?:player|embed)\.twitch\.tv$/.test(location.hostname) || location.pathname.startsWith('/embed/');
        if (nested && !embed) return;
        if (location.hostname === 'clips.twitch.tv' || /^\/[^/]+\/clip\//.test(location.pathname)) return;
        if (localStorage.getItem('reyohoho_stall_watchdog') === 'false') return;
    } catch (_) { return; }

    let verbose = true, hardReload = true, stallSeconds = 8, initialSeconds = 18;
    try {
        verbose = localStorage.getItem('reyohoho_stall_verbose') !== 'false';
        hardReload = localStorage.getItem('reyohoho_stall_hard') !== 'false';
        const steady = parseInt(localStorage.getItem('reyohoho_stall_seconds'), 10);
        const initial = parseInt(localStorage.getItem('reyohoho_stall_initial_seconds'), 10);
        if (steady >= 2) stallSeconds = steady;
        if (initial >= 5) initialSeconds = initial;
    } catch (_) {}
    const COOLDOWN_MS = 15000;
    const RESUME_MS = 8000;
    const recovery = window.__reyohohoPlayerRecovery = {
        channelKey,
        lastReloadAt: 0,
        ignorePauseUntil: 0,
        vaft: null,
        isProgrammaticPause(video) {
            return Date.now() < this.ignorePauseUntil || isRteRestarting(video);
        },
        canReload() {
            const cooldown = consecutiveRecoveries < 3 ? COOLDOWN_MS
                : Math.min(300000, 60000 * 2 ** Math.min(consecutiveRecoveries - 3, 3));
            return enabled() && !externalRecoveryBlocked(context().video)
                && (!this.lastReloadAt || Date.now() - this.lastReloadAt >= cooldown);
        },
        noteReload(source, stableBypass = false) {
            try {
                if (pendingRecovery) finishRecovery('unconfirmed', 'superseded');
                const video = context().video;
                pendingRecovery = { source, attempt: ++recoveryAttempt, at: Date.now(), channel: channelKey(), video,
                    time: video?.currentTime ?? -1, frames: totalFrames(video), ticks: 0,
                    originalVideo: hardReload ? video : null,
                    resume: !!video && !video.paused && !video.ended && !video.seeking && !document.hidden };
                window.__rteDiagnostics?.record('recovery.reload', { source, attempt: recoveryAttempt, channel: channelKey(), stallSeconds, initialSeconds, hardReload, stableBypass });
            } catch (_) { pendingRecovery = null; }
            this.lastReloadAt = Date.now();
            consecutiveRecoveries++;
            progressTicks = 0;
            this.ignorePauseUntil = this.lastReloadAt + 2000;
            userPauseIntent = false;
            frozenSince = 0;
            lastTime = -1;
            const state = this.vaft?.state;
            if (state) {
                state.lastReloadAt = this.lastReloadAt;
                state.weJustPaused = this.lastReloadAt;
                state.userPauseIntent = false;
                state.loggedPauseIntent = false;
                state.adStallStartAt = 0;
            }
        }
    };

    // Same named/structural player matches as VAFT, without depending on its closure.
    function findPlayerAndState() {
        const root = document.querySelector('#root');
        if (!root) return null;
        const key = Object.keys(root).find(k => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
        const container = root._reactRootContainer?._internalRoot?.current || root[key];
        const fiber = container?.current || container;
        if (!fiber) return null;
        function find(match) {
            const nodes = [fiber];
            // shortcut: cap private React-tree traversal; fail closed if Twitch grows past this bound.
            for (let count = 0; nodes.length && count < 50000; count++) {
                const node = nodes.pop();
                if (node.stateNode && match(node.stateNode)) return node.stateNode;
                if (node.sibling) nodes.push(node.sibling);
                if (node.child) nodes.push(node.child);
            }
            return null;
        }
        const owner = find(node => node.setPlayerActive && node.props?.mediaPlayerInstance);
        let player = owner?.props.mediaPlayerInstance;
        if (player?.playerInstance) player = player.playerInstance;
        player ||= find(node => node.getHTMLVideoElement && node.getBufferDuration && node.core?.state);
        const state = find(node => node.setSrc && node.setInitialPlaybackSettings)
            || find(node => node.setSrc && node.setStreamManagerNode && !node.getHTMLVideoElement)
            || find(node => node.state?.videoPlayerInstance?.playerMode !== undefined)?.state.videoPlayerInstance;
        return player && state ? { player, state } : null;
    }

    let observedVideo = null, observedPlayer = null, userPauseIntent = false;
    let externalUntil = 0, externalResetPending = false, rteSuspended = false, rteBusySince = 0;
    let lastTime = -1, lastFrames, progressTicks = 0, frozenSince = 0, lastLogAt = 0, lastRecoveryAt = 0;
    let recoveryTimes = [], everPlayed = false, lastChannel = null;
    // Source resets are not recovery; only playback progress or navigation clears retry backoff.
    let consecutiveRecoveries = 0;
    let neverStartedRecoveries = 0, channelUnavailable = false;
    let pendingRecovery = null, recoveryAttempt = 0;
    function finishRecovery(outcome, reason) {
        const pending = pendingRecovery;
        pendingRecovery = null;
        try {
            window.__rteDiagnostics?.record('recovery.' + outcome, {
                source: pending.source, attempt: pending.attempt, ms: Date.now() - pending.at, reason,
                resumeAttempted: !!pending.resumeAttempted
            });
        } catch (_) {}
    }
    function totalFrames(video) {
        try { return video?.getVideoPlaybackQuality?.().totalVideoFrames; } catch (_) { return undefined; }
    }
    // A hard reload can replace both the player and its video after play() returns.
    // Only the teardown pause belongs to us. Never retry a viewer's pause.
    function cancelResume() {
        if (pendingRecovery) pendingRecovery.resume = false;
    }
    function setUserPause(paused) {
        userPauseIntent = paused;
        if (recovery.vaft?.state) recovery.vaft.state.userPauseIntent = paused;
    }
    // A native pause during setSrc is expected. Explicit player controls take
    // precedence even during that grace period, including keyboard activation.
    function playbackControl(event) {
        if (!pendingRecovery) return;
        const target = event.target;
        const button = target?.closest?.('[data-a-target="player-play-pause-button"]');
        if (event.type === 'keydown') {
            if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
            const code = event.code || event.key;
            if (code !== 'MediaPlayPause' && code !== 'MediaPause') {
                if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName)
                    || (!button && (/^(BUTTON|A)$/.test(target?.tagName)
                        || target?.closest?.('[role="button"], [role="slider"], [role="textbox"]')))) return;
                if (code !== 'Space' && code !== 'KeyK' && !(button && (code === 'Enter' || code === 'NumpadEnter'))) return;
            }
        } else {
            if (event.button > 0) return;
            if (target !== observedVideo && !button && !target?.matches?.('[data-a-target="player-overlay-click-handler"]')) return;
        }
        pendingRecovery.userControl = true;
        cancelResume();
    }
    for (const type of ['pointerdown', 'click', 'keydown']) document.addEventListener(type, playbackControl, true);
    function observeRecovery(video, blocked, player) {
        const pending = pendingRecovery;
        if (!pending) return;
        if (pending.channel !== channelKey()) { finishRecovery('unconfirmed', 'navigation'); return; }
        if (!enabled()) { finishRecovery('unconfirmed', 'disabled'); return; }
        if (pending.userControl && video?.paused) setUserPause(true);
        if (blocked || (video && isUserPaused(video))) { finishRecovery('unconfirmed', 'external-control'); return; }
        if (!video) {
            if (Date.now() - pending.at >= 45000) finishRecovery('unconfirmed', 'observation-timeout');
            return;
        }
        const age = Date.now() - pending.at;
        if (pending.resume && (document.hidden || navigator.onLine === false || isOffline() || video.ended
            || video.seeking || video.error || age > RESUME_MS)) cancelResume();
        if (pending.resume && video !== pending.originalVideo && age >= 2000 && video.paused && video.readyState >= 1) {
            cancelResume();
            pending.resumeAttempted = true;
            try { player.play()?.catch?.(() => {}); } catch (_) {}
        }
        const frames = totalFrames(video);
        const hasFrames = video.videoWidth > 0 && video.videoHeight > 0 && Number.isFinite(frames) && Number.isFinite(pending.frames);
        const progressing = video === pending.video && video.currentTime - pending.time > 0.05
            && (!hasFrames || frames > pending.frames)
            && !video.paused && !video.seeking && !video.ended && !video.error && video.readyState >= 2;
        if (progressing) cancelResume();
        pending.ticks = progressing ? pending.ticks + 1 : 0;
        pending.video = video; pending.time = video.currentTime; pending.frames = frames;
        if (pending.ticks >= 2) finishRecovery('progress', 'primary-video-advancing');
        else if (Date.now() - pending.at >= 45000) finishRecovery('unconfirmed', 'observation-timeout');
    }
    function noteExternalReset() {
        // One grace period per failed start; repeated loadstart events are not progress.
        if (externalResetPending) return;
        externalResetPending = true;
        externalUntil = Date.now() + initialSeconds * 1000;
        recovery.ignorePauseUntil = Math.max(recovery.ignorePauseUntil, Date.now() + 2000);
        frozenSince = 0;
        lastTime = -1;
        neverStartedRecoveries = 0;
        channelUnavailable = false;
    }
    function onSourceReset(event) {
        // A new load on the same DOM element is also a valid replacement.
        if (event?.type === 'loadstart' && pendingRecovery?.originalVideo === event.target) {
            pendingRecovery.originalVideo = null;
        }
        if (!enabled() || (recovery.lastReloadAt && Date.now() - recovery.lastReloadAt < COOLDOWN_MS)) return;
        noteExternalReset();
    }
    function playerContainer(video) {
        return video?.closest('.persistent-player, [data-a-target="video-player"], .video-player')
            || video?.closest('.video-player__container') || null;
    }
    function isRteRewinding(video) {
        const vod = playerContainer(video)?.querySelector('.rte-lr-vod-video');
        return !!(vod?.isConnected && vod.getClientRects().length && getComputedStyle(vod).visibility !== 'hidden');
    }
    function isRteRestarting(video) {
        const now = Date.now();
        const busy = playerContainer(video)?.querySelector('.rte-restart-player-button[aria-busy="true"]');
        if (!busy) rteBusySince = 0;
        else if (!rteBusySince) rteBusySince = now;
        // RTE's restart waits up to 20s; a stale busy button must not disable us forever.
        return !!busy && now - rteBusySince < 20000;
    }
    function externalRecoveryBlocked(video) {
        const now = Date.now();
        const restarting = isRteRestarting(video);
        if (isRteRewinding(video) || restarting) {
            rteSuspended = true;
            frozenSince = 0;
            lastTime = -1;
            return true;
        }
        if (rteSuspended) {
            rteSuspended = false;
            externalResetPending = false;
            noteExternalReset();
        }
        return now < externalUntil;
    }
    function onPause() {
        if (pendingRecovery?.userControl) { setUserPause(true); return; }
        const ownPause = recovery.isProgrammaticPause(observedVideo);
        if (ownPause && pendingRecovery?.originalVideo === observedVideo) return;
        if (observedVideo?.readyState >= 2) cancelResume();
        const vaftPause = recovery.vaft?.state.weJustPaused;
        if (observedVideo?.error?.code >= 2) return;
        if (!ownPause && (!vaftPause || Date.now() - vaftPause > 2000)) userPauseIntent = true;
    }
    function onPlay() {
        if (pendingRecovery) pendingRecovery.userControl = false;
        setUserPause(false);
    }
    function observe(video) {
        if (video === observedVideo) return;
        if (observedVideo) {
            observedVideo.removeEventListener('pause', onPause);
            observedVideo.removeEventListener('play', onPlay);
            observedVideo.removeEventListener('emptied', onSourceReset);
            observedVideo.removeEventListener('loadstart', onSourceReset);
        }
        const replaced = video && (observedVideo || everPlayed);
        observedVideo = video;
        const replacing = pendingRecovery?.resume && pendingRecovery.channel === channelKey()
            && Date.now() - pendingRecovery.at <= RESUME_MS;
        userPauseIntent = !!(!replacing && video?.paused && video.readyState >= 2 && Date.now() >= recovery.ignorePauseUntil);
        lastTime = -1;
        frozenSince = 0;
        if (video) {
            video.addEventListener('pause', onPause);
            video.addEventListener('play', onPlay);
            video.addEventListener('emptied', onSourceReset);
            video.addEventListener('loadstart', onSourceReset);
            if (replaced) onSourceReset();
        }
    }
    function context() {
        let ps = recovery.vaft?.getPlayerAndState();
        if (!ps?.player || !ps?.state) ps = findPlayerAndState();
        const player = ps?.player;
        const candidate = player?.getHTMLVideoElement?.();
        const video = candidate?.isConnected === false ? null : candidate || null;
        if (player && observedPlayer && player !== observedPlayer) onSourceReset();
        if (player) observedPlayer = player;
        observe(video);
        return { ps, player, video };
    }
    function channelKey() {
        if (location.hostname === 'player.twitch.tv') {
            const name = new URLSearchParams(location.search).get('channel') || '';
            return /^[a-z0-9_]{2,25}$/i.test(name) ? name.toLowerCase() : null;
        }
        return (location.pathname || '').match(/^\/(?:popout\/|moderator\/)?([^/]+)/i)?.[1].toLowerCase() || null;
    }
    function isOffline() {
        return !!document.querySelector('#offline-channel-main-content, [data-a-target="player-overlay-offline"], [data-test-selector="offline-channel"]');
    }
    function isUserPaused(video) {
        return video.paused && (userPauseIntent || recovery.vaft?.state.userPauseIntent);
    }
    function bufferAhead(video) {
        for (let i = 0; i < video.buffered.length; i++) {
            if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) {
                return video.buffered.end(i) - video.currentTime;
            }
        }
        return 0;
    }
    function snapshot(reason, c) {
        if (!verbose) return;
        const video = c.video;
        const ahead = bufferAhead(video);
        console.log('[ReYohoho WD] ' + reason + ' | t=' + video.currentTime.toFixed(2)
            + ' ahead=' + ahead.toFixed(2) + ' paused=' + video.paused
            + ' readyState=' + video.readyState + ' hidden=' + document.hidden);
    }
    function preserveSettings(c) {
        try {
            const player = c.player, video = c.video;
            const group = player.getQuality?.()?.group || player.core?.state?.quality?.group;
            if (group && player.isAutoQualityMode?.() === false && !localStorage.getItem('video-quality')) {
                localStorage.setItem('video-quality', JSON.stringify({ default: group }));
            }
            localStorage.setItem('video-muted', JSON.stringify({ default: video.muted }));
            localStorage.setItem('volume', String(player.getVolume?.() ?? video.volume));
        } catch (_) {}
    }
    function recover(c) {
        const now = Date.now();
        if (!c.ps?.state?.setSrc || !recovery.canReload('watchdog')) return;
        recoveryTimes = recoveryTimes.filter(t => now - t < 5 * 60 * 1000);
        if (recoveryTimes.length >= 6) return;
        if (!everPlayed && neverStartedRecoveries >= 1) {
            channelUnavailable = true;
            return;
        }
        recoveryTimes.push(now);
        lastRecoveryAt = now;
        if (!everPlayed) neverStartedRecoveries++;
        snapshot('RECOVERY ' + (hardReload ? 'hard' : 'soft') + ' reload', c);
        userPauseIntent = false;
        preserveSettings(c);
        const video = c.video, wasUnmuted = !video.muted, channel = channelKey();
        let stableBypass = false;
        if (!everPlayed && video.readyState < 2 && !totalFrames(video) && recovery.bypassStableLive) {
            try { recovery.bypassStableLive(); stableBypass = true; } catch (_) {}
        }
        recovery.noteReload('watchdog', stableBypass);
        let done = false, unmuteCurrent = wasUnmuted, unmuteOriginal = wasUnmuted;
        const restore = () => {
            if (done) return;
            done = true;
            document.removeEventListener('canplay', listener, true);
            document.removeEventListener('playing', listener, true);
            document.removeEventListener('loadeddata', listener, true);
            document.removeEventListener('volumechange', volumeListener, true);
            if (channelKey() !== channel) return;
            try {
                const current = context().video;
                if (current && unmuteCurrent) current.muted = false;
                if (unmuteOriginal && video !== current && video.isConnected) video.muted = false;
            } catch (_) {}
        };
        const volumeListener = event => {
            if (event.target.muted) return;
            // Once another owner unmutes a video, later mute choices are no longer ours to undo.
            if (event.target === video) unmuteOriginal = false;
            if (event.target === context().video) unmuteCurrent = false;
            if (!unmuteOriginal && !unmuteCurrent) restore();
        };
        const listener = event => {
            if (event.target === context().video) restore();
        };
        if (wasUnmuted) {
            video.muted = true;
            document.addEventListener('canplay', listener, true);
            document.addEventListener('playing', listener, true);
            document.addEventListener('loadeddata', listener, true);
            document.addEventListener('volumechange', volumeListener, true);
            setTimeout(restore, 4000);
        }
        try {
            c.ps.state.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: true });
            context().player?.play()?.catch?.(() => {});
        } catch (error) {
            restore();
            console.warn('[ReYohoho WD] recovery error:', error);
        }
    }

    setInterval(() => {
        try {
            if (!enabled()) {
                frozenSince = 0;
                if (pendingRecovery) finishRecovery('unconfirmed', 'disabled');
                return;
            }
            const channel = channelKey();
            if (channel !== lastChannel) recovery.resetStableLive?.();
            const now = Date.now(), c = context();
            if (!c.player || !c.video || c.ps.state?.props?.content?.type !== 'live') {
                observeRecovery(null, false);
                lastTime = -1;
                frozenSince = 0;
                return;
            }
            if (channel !== lastChannel) {
                if (lastChannel !== null) {
                    consecutiveRecoveries = 0;
                    recoveryTimes = [];
                    externalUntil = 0;
                    externalResetPending = false;
                    rteSuspended = false;
                    rteBusySince = 0;
                }
                lastChannel = channel;
                everPlayed = false;
                frozenSince = 0;
                lastTime = -1;
                neverStartedRecoveries = 0;
                channelUnavailable = false;
            }
            const video = c.video, time = video.currentTime;
            const externalBlocked = externalRecoveryBlocked(video);
            observeRecovery(video, rteSuspended, c.player);
            if (rteSuspended) return;
            const ahead = bufferAhead(video);
            const advancing = lastTime >= 0 && time - lastTime > 0.05;
            const frames = totalFrames(video);
            const hasFrames = video.videoWidth > 0 && video.videoHeight > 0 && Number.isFinite(frames) && Number.isFinite(lastFrames);
            const progressing = advancing && !video.paused && !video.seeking && !video.ended && !video.error && video.readyState >= 2
                && (!hasFrames || frames > lastFrames);
            progressTicks = progressing ? progressTicks + 1 : 0;
            if (progressTicks >= 2) consecutiveRecoveries = 0;
            lastTime = time; lastFrames = frames;
            if (advancing || video.ended) {
                if (advancing) {
                    externalResetPending = false;
                    externalUntil = 0;
                    everPlayed = true;
                    neverStartedRecoveries = 0;
                    channelUnavailable = false;
                }
                frozenSince = 0;
                return;
            }
            const deadAfterReload = !everPlayed && neverStartedRecoveries >= 1 && lastRecoveryAt
                && now - lastRecoveryAt >= 8000 && c.player.getState?.() === 'Idle'
                && video.readyState === 0 && video.buffered.length === 0;
            if (channelUnavailable || isOffline() || deadAfterReload) {
                channelUnavailable = true;
                frozenSince = 0;
                return;
            }
            const mediaFailed = video.error?.code >= 2;
            if (isUserPaused(video) || document.hidden || navigator.onLine === false || (!mediaFailed && ahead >= 1.5)) {
                frozenSince = 0;
                return;
            }
            if (!frozenSince) { frozenSince = now; snapshot('freeze start (buffer drained)', c); }
            const vaft = recovery.vaft;
            const settling = !everPlayed || vaft?.state.inAdBreak || vaft?.isStripping()
                || (recovery.lastReloadAt && now - recovery.lastReloadAt < 20000);
            const threshold = settling ? initialSeconds : stallSeconds;
            if (verbose && now - lastLogAt >= 2000) {
                lastLogAt = now;
                snapshot('frozen ' + ((now - frozenSince) / 1000).toFixed(1) + 's (need ' + threshold + 's)', c);
            }
            if (!externalBlocked && now - frozenSince >= threshold * 1000 && recovery.canReload('watchdog')) {
                frozenSince = 0;
                recover(c);
            }
        } catch (error) {
            frozenSince = 0;
            lastTime = -1;
            if (verbose) console.warn('[ReYohoho WD] observation unavailable:', error);
        }
    }, 1000);
    console.log('[ReYohoho WD] watchdog ready for VAFT / Stable Live (stall=' + stallSeconds + 's)');
})();


// Shared by the page and its player Worker; keep the factory self-contained for toString().
function createStableLiveFetch(realFetch, recovery = {}) {
    const IDLE_MS = 1000;
    const DEADLINE_MS = 8000;
    const MAX_BYTES = 16 * 1024 * 1024;
    const TTL_MS = 60000;
    const variants = new Map();
    const segments = new Map();
    let buffering = 0;
    let hedges = 0;

    function remember(map, url, limit) {
        map.delete(url);
        map.set(url, Date.now());
        while (map.size > limit) map.delete(map.keys().next().value);
    }
    function fresh(map, url) {
        const at = map.get(url);
        if (at === undefined) return false;
        if (Date.now() - at < TTL_MS) return true;
        map.delete(url);
        return false;
    }
    function cdn(url) {
        return url.protocol === 'https:' && url.hostname.endsWith('.ttvnw.net');
    }
    function liveMaster(url) {
        return url.hostname === 'usher.ttvnw.net' && /^\/api\/(?:v[12]\/)?channel\/hls\/[^/]+\.m3u8$/.test(url.pathname);
    }
    function resolve(uri, base) {
        try {
            const url = new URL(uri.trim(), base);
            return cdn(url) ? url.href : null;
        } catch (_) { return null; }
    }
    function cancel(body) {
        if (body) body.cancel().catch(() => {});
    }
    function withText(response, text) {
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        headers.delete('content-encoding');
        // A constructed Response loses the final URL, including the base for relative URIs.
        function metadata(copy) {
            for (const key of ['url', 'redirected', 'type']) {
                Object.defineProperty(copy, key, { value: response[key], configurable: true });
            }
            Object.defineProperty(copy, 'clone', {
                value: function () { return metadata(Response.prototype.clone.call(this)); }
            });
            return copy;
        }
        return metadata(new Response(text, { status: response.status, statusText: response.statusText, headers }));
    }
    async function playlist(request, url) {
        const response = await realFetch(request);
        if (response.status !== 200 || !response.body || response.type === 'opaque') return response;
        const reader = response.clone().body.getReader();
        let timer;
        const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), IDLE_MS); });
        let text = '', bytes = 0;
        const decoder = new TextDecoder();
        try {
            while (true) {
                const chunk = await Promise.race([reader.read(), deadline]);
                if (!chunk) {
                    cancel(reader);
                    return response;
                }
                const { done, value } = chunk;
                if (done) break;
                bytes += value.byteLength;
                if (bytes > 512 * 1024) {
                    cancel(reader);
                    return response;
                }
                text += decoder.decode(value, { stream: true });
            }
            text += decoder.decode();
        } catch (error) {
            cancel(reader);
            if (request.signal.aborted) throw error;
            return response;
        } finally {
            clearTimeout(timer);
            reader.releaseLock();
        }
        if (!text.startsWith('#EXTM3U') || /^#EXT-X-(?:ENDLIST|PLAYLIST-TYPE|PART(?:-INF)?):?/m.test(text)) return response;
        const base = response.url || url.href;
        const lines = text.split(/\r?\n/);
        if (liveMaster(url) && text.includes('#EXT-X-STREAM-INF:')) {
            for (let i = 0; i < lines.length; i++) {
                const uri = lines[i].startsWith('#EXT-X-STREAM-INF:') ? lines[i + 1]
                    : lines[i].startsWith('#EXT-X-MEDIA:') ? (lines[i].match(/URI="([^"]+)"/) || [])[1] : null;
                const target = uri && resolve(uri, base);
                if (target) remember(variants, target, 64);
            }
            return response;
        }
        const known = fresh(variants, url.href);
        if ((!known && !/^#EXT-X-TWITCH-(?:LIVE-SEQUENCE|ELAPSED-SECS):/m.test(text))
            || !text.includes('#EXTINF:') || text.includes('#EXT-X-BYTERANGE:')) return response;
        if (known) remember(variants, url.href, 64);
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXTINF:')) continue;
            let j = i + 1;
            while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
            const target = lines[j] && resolve(lines[j], base);
            if (target) remember(segments, target, 256);
        }
        const filtered = lines.filter(line => !/^#EXT-X-TWITCH-PREFETCH(?::|-DISCONTINUITY(?:$|:))/.test(line));
        if (filtered.length === lines.length) return response;
        cancel(response.body);
        return withText(response, filtered.join('\n'));
    }

    function loadSegment(request) {
        buffering++;
        return new Promise((resolveLoad, rejectLoad) => {
            const attempts = [];
            let settled = false, hedgeStarted = false, lastError;
            const abortError = () => request.signal.reason || new DOMException('Aborted', 'AbortError');
            const deadline = setTimeout(() => finish(null, new DOMException('Segment load timed out', 'TimeoutError')), DEADLINE_MS);
            const onAbort = () => finish(null, abortError());
            request.signal.addEventListener('abort', onAbort, { once: true });

            function releaseHedge(attempt) {
                if (attempt.hedge) {
                    attempt.hedge = false;
                    hedges--;
                }
            }
            function stop(attempt) {
                clearTimeout(attempt.timer);
                attempt.controller.abort();
                cancel(attempt.reader);
                cancel(attempt.response && attempt.response.body);
                releaseHedge(attempt);
            }
            function finish(winner, error) {
                if (settled) return;
                settled = true;
                if (hedgeStarted || error) {
                    try { globalThis.__rteDiagnostics?.record('stable.segment', { url: request.url, hedgeStarted, wonByHedge: !!winner?.hedge, error: error?.name }); } catch (_) {}
                }
                clearTimeout(deadline);
                request.signal.removeEventListener('abort', onAbort);
                buffering--;
                for (const attempt of attempts) {
                    clearTimeout(attempt.timer);
                    if (attempt !== winner) stop(attempt);
                    else releaseHedge(attempt);
                }
                if (!winner) rejectLoad(error);
                else resolveLoad(winner.response);
            }
            function arm(attempt) {
                clearTimeout(attempt.timer);
                if (settled || hedgeStarted) return;
                attempt.timer = setTimeout(() => {
                    if (settled || hedgeStarted) return;
                    if (hedges < 1) {
                        hedgeStarted = true;
                        hedges++;
                        launch(true);
                    } else arm(attempt);
                }, IDLE_MS);
            }
            async function launch(isHedge) {
                const attempt = { controller: new AbortController(), reader: null, response: null, timer: null, done: false, hedge: isHedge };
                attempts.push(attempt);
                try {
                    const options = { signal: AbortSignal.any([request.signal, attempt.controller.signal]) };
                    if (isHedge) options.cache = 'no-store';
                    arm(attempt);
                    const response = await realFetch(new Request(request, options));
                    attempt.response = response;
                    if (settled) { stop(attempt); return; }
                    if (response.status !== 200) {
                        if (!isHedge) { finish(attempt); return; }
                        throw new TypeError('Hedged segment HTTP error');
                    }
                    const length = Number(response.headers.get('content-length'));
                    const encoding = response.headers.get('content-encoding');
                    if (!response.body || response.type === 'opaque' || response.headers.has('content-range')
                        || (encoding && encoding !== 'identity') || length > MAX_BYTES) {
                        if (isHedge) throw new TypeError('Unsupported hedged segment response');
                        finish(attempt);
                        return;
                    }
                    const reader = response.clone().body.getReader();
                    attempt.reader = reader;
                    let bytes = 0;
                    while (true) {
                        arm(attempt);
                        const { done, value } = await reader.read();
                        if (settled) return;
                        if (done) {
                            if (bytes === 0 || (length > 0 && bytes !== length)) throw new TypeError('Empty or truncated segment');
                            reader.releaseLock();
                            attempt.reader = null;
                            finish(attempt);
                            return;
                        }
                        bytes += value.byteLength;
                        if (bytes >= MAX_BYTES) {
                            // shortcut: tee queues may exceed the cap by one browser chunk; stream oversized segments without hedging.
                            cancel(reader);
                            attempt.reader = null;
                            finish(attempt);
                            return;
                        }
                    }
                } catch (error) {
                    if (settled) return;
                    attempt.done = true;
                    lastError = error;
                    stop(attempt);
                    if (attempts.every(a => a.done)) finish(null, request.signal.aborted ? abortError() : lastError);
                }
            }
            if (request.signal.aborted) onAbort();
            else launch(false);
        });
    }

    return function stableLiveFetch(input, init) {
        let request, url, method;
        try {
            method = ((init && init.method) || (input instanceof Request && input.method) || 'GET').toUpperCase();
            if (method === 'GET') url = new URL(input instanceof Request ? input.url : input);
        } catch (_) { return realFetch(input, init); }
        if (method !== 'GET' || !cdn(url)) return realFetch(input, init);
        // Even while bypassed, learn the variant URLs from the unchanged master.
        // Otherwise markerless live playlists stay unrecognised after recovery.
        const master = liveMaster(url);
        if (!master && recovery.until > Date.now()) return realFetch(input, init);
        try { request = new Request(input, init); }
        catch (_) { return realFetch(input, init); }
        if (request.method !== 'GET' || !cdn(url) || request.signal.aborted || request.headers.has('range')) return realFetch(input, init);
        if (fresh(segments, url.href)) {
            if (buffering < 2 && typeof ReadableStream !== 'undefined'
                && typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') return loadSegment(request);
            return realFetch(input, init);
        }
        if (typeof ReadableStream !== 'undefined' && (master || fresh(variants, url.href)
            || /\.m3u8$/.test(url.pathname) || (/\/playlist\//.test(url.pathname)
                && !/\.(?:ts|mp4|m4s|aac|vtt)$/.test(url.pathname)))) return playlist(request, url);
        return realFetch(input, init);
    };
}

// Insert after the directive prologue, otherwise an original "use strict" stops being a directive.
function createWorkerScriptURL(source, prefix) {
    const trivia = /^(?:\s|\/\/[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)*/;
    let end = source.startsWith('#!') ? (source.indexOf('\n') + 1 || source.length) : 0;
    while (true) {
        const start = end + source.slice(end).match(trivia)[0].length;
        const literal = source.slice(start).match(/^(?:"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*')/);
        if (!literal) break;
        const after = start + literal[0].length;
        const gap = source.slice(after).match(trivia)[0];
        const next = after + gap.length;
        if (source[next] === ';') end = next + 1;
        else if (next === source.length || (/[\r\n]/.test(gap)
            && !/^(?:[([.`*/%<>=&|^,?:]|\+(?!\+)|-(?!-)|in\b|instanceof\b)/.test(source.slice(next)))) end = after;
        else break;
    }
    const sourceUrl = URL.createObjectURL(new Blob([source.slice(0, end), '\n;\n', prefix, source.slice(end)], { type: 'application/javascript' }));
    let url;
    const revoke = () => { URL.revokeObjectURL(sourceUrl); if (url) URL.revokeObjectURL(url); };
    try {
        // AdGuard Extra extracts the first single-quoted string as an importScripts URL.
        url = URL.createObjectURL(new Blob([`importScripts('${sourceUrl}');`], { type: 'application/javascript' }));
        return { url, revoke };
    } catch (error) { revoke(); throw error; }
}

(function installStableLive() {
    if (typeof window === 'undefined') return;
    try {
        if (localStorage.getItem('reyohoho_enabled') === 'false'
            || localStorage.getItem('reyohoho_stable_live') !== 'true' || window.__reyohohoStableLive) return;
    } catch (_) { return; }
    window.__reyohohoStableLive = true;
    // Let one failed startup try Twitch's own prefetch and segment reads.
    // Keep routing, VAFT and the saved Stable Live preference unchanged.
    const playerRecovery = window.__reyohohoPlayerRecovery;
    let until = 0, channel = null;
    const recovery = {
        get until() {
            // A fetch or Worker can arrive before the watchdog's next tick.
            if (until && (until <= Date.now() || channel !== playerRecovery.channelKey())) setBypass(0);
            return until;
        }
    };
    const workers = new Set();
    function setBypass(deadline) {
        if (!deadline && !until) return;
        until = deadline;
        channel = until ? playerRecovery.channelKey() : null;
        for (const ref of workers) {
            const worker = ref.deref();
            if (!worker) { workers.delete(ref); continue; }
            try { worker.postMessage({ type: 'reyohoho-stable-recovery', until }); } catch (_) {}
        }
    }
    window.fetch = createStableLiveFetch(window.fetch.bind(window), recovery);
    if (playerRecovery) {
        playerRecovery.bypassStableLive = () => setBypass(Date.now() + 45000);
        playerRecovery.resetStableLive = () => setBypass(0);
    }
    const OriginalWorker = window.Worker;
    if (!OriginalWorker) return;
    const prefix = () => (window.__rteDiagnosticWorkerSource || '') + `/* reyohoho-stable-live-worker */
if (!self.__reyohohoStableLive) {
    self.__reyohohoStableLive = true;
    const recovery = { until: ${recovery.until} };
    self.addEventListener('message', event => {
        if (event.data?.type !== 'reyohoho-stable-recovery') return;
        event.stopImmediatePropagation();
        if (Number.isFinite(event.data.until)) recovery.until = Math.min(event.data.until, Date.now() + 45000);
    }, true);
    self.fetch = (${createStableLiveFetch.toString()})(self.fetch.bind(self), recovery);
}
`;
    class StableWorker extends OriginalWorker {
        constructor(url, options) {
            let patched;
            try {
                const parsed = new URL(url, location.href);
                if (parsed.protocol === 'blob:' && /^https:\/\/(?:[^/]+\.)?twitch\.tv$/.test(parsed.origin)
                    && !(options && options.type === 'module')) {
                    const xhr = new XMLHttpRequest();
                    xhr.open('GET', parsed.href, false);
                    xhr.send();
                    if (xhr.responseText && !xhr.responseText.includes('/* reyohoho-stable-live-worker */')) {
                        patched = createWorkerScriptURL(xhr.responseText, prefix());
                    }
                }
            } catch (_) { /* Leave an unreadable worker untouched. */ }
            try { super(patched?.url || url, options); }
            catch (error) {
                if (!patched) throw error;
                patched.revoke();
                super(url, options);
                return;
            }
            if (patched) {
                try {
                    this.__rteWorkerHooks = { ...this.__rteWorkerHooks, stable: 'injected' };
                    window.__rteDiagnostics?.record('worker.hook', { workerId: this.__rteWorkerId, mode: 'stable', action: 'injected' });
                } catch (_) {}
                const revoke = patched.revoke;
                this.addEventListener('message', revoke, { once: true });
                this.addEventListener('error', revoke, { once: true });
                const terminate = this.terminate;
                const ref = typeof WeakRef === 'function' ? new WeakRef(this) : null;
                if (ref) {
                    for (const old of workers) if (!old.deref()) workers.delete(old);
                    workers.add(ref);
                }
                this.terminate = function () { workers.delete(ref); revoke(); return terminate.call(this); };
            }
        }
    }
    // VAFT removes constructors whose source contains "twitch"; ours is compatible.
    Object.defineProperty(StableWorker, 'toString', { value: () => 'function Worker() { [native code] }' });
    window.Worker = StableWorker;
})();




// Inject styles when DOM is ready
(function injectStyles() {
    const style = document.createElement('style');
    style.textContent = `/* ============================================
   ReYohoho Twitch Proxy - Styles
   Twitch-native dark surface, one accent (Twitch purple), status colors
   only for status. Tokens are scoped to the panel so nothing leaks into
   Twitch's own UI.
   ============================================ */

.reyohoho-proxy-settings {
    --rh-surface: #1f1f23;
    --rh-sunken: rgba(0, 0, 0, 0.22);
    --rh-hover: rgba(255, 255, 255, 0.06);
    --rh-border: rgba(255, 255, 255, 0.08);
    --rh-border-strong: rgba(255, 255, 255, 0.2);
    --rh-text: #efeff1;
    --rh-text-2: #adadb8;
    --rh-text-3: #7d7d87;
    --rh-accent: #9147ff;
    --rh-accent-hover: #a970ff;
    --rh-accent-text: #bf94ff;
    --rh-boosty: #ff904f;
    --rh-accent-soft: rgba(145, 71, 255, 0.16);
    --rh-ok: #3ddc97;
    --rh-warn: #ffb31a;
    --rh-bad: #ff6b6b;

    container: rh-settings / inline-size;
    margin: 5px 6px;
    background: var(--rh-surface);
    border: 1px solid var(--rh-border);
    border-radius: 10px;
    color: var(--rh-text);
    font-family: inherit;
    font-size: 13px;
    line-height: 1.3;
    text-align: left;
    overflow: hidden;
}

.reyohoho-proxy-settings *,
.reyohoho-proxy-settings *::before,
.reyohoho-proxy-settings *::after {
    box-sizing: border-box;
}

/* ---------- Header ---------- */

.reyohoho-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    padding: 5px 9px;
    border-bottom: 1px solid var(--rh-border);
}

.reyohoho-logo {
    width: 20px;
    height: 20px;
    flex-shrink: 0;
}

.reyohoho-brand {
    display: flex;
    align-items: baseline;
    gap: 5px;
}

.reyohoho-title {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.01em;
}

.reyohoho-version {
    font-size: 11px;
    font-weight: 400;
    color: var(--rh-text-2);
    font-variant-numeric: tabular-nums;
}

/* ---------- Diagnostic support ID ---------- */

.reyohoho-diag {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 4px 6px;
    padding: 6px 9px;
    border-top: 1px solid var(--rh-border);
}

.reyohoho-diag-id {
    width: 100%;
    min-width: 0;
    padding: 4px;
    border: 1px solid var(--rh-border-strong);
    border-radius: 4px;
    background: var(--rh-sunken);
    color: var(--rh-text);
    font-family: monospace;
    font-size: 11px;
    user-select: text;
    flex: 1;
    min-height: 26px;
}

.reyohoho-diag-copy {
    min-inline-size: 24px;
    min-block-size: 26px;
    padding: 4px 7px;
    border: 1px solid var(--rh-border-strong);
    border-radius: 4px;
    background: var(--rh-hover);
    color: var(--rh-text);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
}

.reyohoho-diag-copy:disabled { opacity: 0.5; cursor: default; }
.reyohoho-diag-copy:focus-visible, .reyohoho-diag-id:focus-visible { outline: 2px solid var(--rh-accent-hover); outline-offset: 2px; }
.reyohoho-diag > .reyohoho-experiment {
    font-size: 11px;
    color: var(--rh-text-2);
    font-weight: 400;
}

.reyohoho-row-desc { grid-column: 1 / -1; }

.reyohoho-diag-label {
    display: flex;
    gap: 6px;
    align-items: center;
    font-size: 11px;
    color: var(--rh-text-2);
    white-space: nowrap;
    min-width: 0;
}

.reyohoho-diag-status:empty,
.reyohoho-proxy-settings:not(.reyohoho-show-help) .reyohoho-row-desc:not(.reyohoho-diag-status),
.reyohoho-proxy-settings:not(.reyohoho-show-help) .reyohoho-scan-help {
    display: none;
}

/* Status pill: text from JS, dot from CSS (data-status). */
.reyohoho-proxy-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px 2px 7px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    color: var(--rh-text-3);
    background: var(--rh-hover);
}

.reyohoho-proxy-status::before {
    content: '';
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
}

.reyohoho-header .reyohoho-proxy-status {
    margin-left: auto;
}

.reyohoho-help-toggle,
.reyohoho-note-dismiss,
.reyohoho-panel-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    min-width: 26px;
    min-height: 26px;
    padding: 4px;
    border: 0;
    border-radius: 6px;
    background: var(--rh-hover);
    color: var(--rh-text-2);
    font: inherit;
    cursor: pointer;
}

.reyohoho-help-toggle {
    font-weight: 700;
    color: var(--rh-accent-text);
}

.reyohoho-note-dismiss {
    min-width: 24px;
    min-height: 24px;
    background: transparent;
    color: var(--rh-warn);
}

.reyohoho-note-dismiss .reyohoho-chevron,
.reyohoho-panel-toggle .reyohoho-chevron {
    color: inherit;
}

.reyohoho-help-toggle[aria-pressed="true"],
.reyohoho-help-toggle:hover,
.reyohoho-note-dismiss:hover,
.reyohoho-panel-toggle:hover {
    background: var(--rh-accent-soft);
    color: var(--rh-accent-text);
}

.reyohoho-panel-toggle[aria-expanded="true"] span,
.reyohoho-compact > :not(.reyohoho-header):not(.reyohoho-promo),
.reyohoho-compact .reyohoho-header > :not(.reyohoho-panel-toggle) {
    display: none;
}

.reyohoho-compact .reyohoho-header {
    padding: 4px;
    border: 0;
}

.reyohoho-compact .reyohoho-panel-toggle {
    width: 100%;
    justify-content: space-between;
    padding: 6px 10px;
    font-size: 12px;
    font-weight: 600;
}

.reyohoho-playback-note {
    margin: 6px 6px 4px 10px;
    font-size: 12px;
    color: var(--rh-warn);
    display: flex;
    align-items: flex-start;
    gap: 3px;
}

.reyohoho-proxy-status[data-status="active"] {
    color: var(--rh-ok);
    background: rgba(61, 220, 151, 0.12);
}

.reyohoho-proxy-status[data-status="ready"] {
    color: var(--rh-accent-text);
    background: var(--rh-accent-soft);
}

.reyohoho-proxy-status[data-status="checking"],
.reyohoho-proxy-status[data-status="direct"] {
    color: var(--rh-warn);
    background: rgba(255, 179, 26, 0.12);
}

.reyohoho-proxy-status[data-status="unavailable"],
.reyohoho-proxy-status[data-status="error"] {
    color: var(--rh-bad);
    background: rgba(255, 107, 107, 0.12);
}

.reyohoho-irc-status {
    margin-left: 0;
    padding: 1px 7px 1px 6px;
    font-size: 10px;
}

/* ---------- Sponsor and project support ---------- */

.reyohoho-playback-note[hidden],
.reyohoho-promo [hidden],
.reyohoho-server-picker[hidden] {
    display: none !important;
}

.reyohoho-goal,
.reyohoho-sponsor,
.reyohoho-support-card {
    display: block;
    padding: 8px 10px;
    background: var(--rh-sunken);
    border-bottom: 1px solid var(--rh-border);
    color: var(--rh-text);
    text-decoration: none;
}

.reyohoho-goal:hover,
.reyohoho-sponsor:hover {
    color: var(--rh-text);
    text-decoration: none;
}

.reyohoho-goal {
    background: rgba(255, 110, 30, 0.10);
    box-shadow: inset 3px 0 var(--rh-boosty);
}

.reyohoho-goal:hover { background: rgba(255, 110, 30, 0.17); }
.reyohoho-goal-head,
.reyohoho-goal-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 5px;
}

.reyohoho-goal-name,
.reyohoho-support-heading {
    font-size: 12px;
    font-weight: 600;
    color: var(--rh-text);
    overflow-wrap: anywhere;
}

.reyohoho-goal-name {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
}

.reyohoho-goal-head svg {
    width: 14px;
    height: 14px;
    color: var(--rh-boosty);
    flex-shrink: 0;
}

.reyohoho-goal-foot {
    margin: 4px 0 6px;
    flex-wrap: wrap;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--rh-text-2);
}

.reyohoho-goal-foot > :first-child { color: var(--rh-boosty); font-weight: 600; }
.reyohoho-goal-sums { margin-left: auto; color: var(--rh-text); }
.reyohoho-goal-percent { color: var(--rh-boosty); margin-left: 3px; }

.reyohoho-goal progress {
    display: block;
    width: 100%;
    height: 3px;
    border: 0;
    border-radius: 2px;
    overflow: hidden;
    appearance: none;
    background: var(--rh-border-strong);
}
.reyohoho-goal progress::-webkit-progress-bar { background: transparent; }
.reyohoho-goal progress::-webkit-progress-value { background: var(--rh-boosty); }
.reyohoho-goal progress::-moz-progress-bar { background: var(--rh-boosty); }

.reyohoho-sponsor {
    background: var(--rh-accent-soft);
    box-shadow: inset 3px 0 var(--rh-accent-hover);
}

.reyohoho-sponsor:hover { background: rgba(145, 71, 255, .26); }

.reyohoho-sponsor-label {
    margin-left: 5px;
    font-size: 11px;
    font-weight: 600;
    color: #d3b5ff;
}

.reyohoho-sponsor-body {
    display: flex;
    align-items: center;
    gap: 7px;
}

.reyohoho-sponsor-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    flex-shrink: 0;
}

.reyohoho-sponsor-text {
    display: flex;
    flex-direction: column;
    gap: 1px;
    flex: 1;
    min-width: 0;
}

.reyohoho-sponsor-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--rh-text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.reyohoho-sponsor-desc {
    font-size: 12px;
    color: var(--rh-text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.reyohoho-sponsor-arrow {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    color: var(--rh-accent-text);
}

/* ---------- Settings rows ---------- */

.reyohoho-group {
    padding: 2px 0;
}

.reyohoho-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
}

.reyohoho-row + .reyohoho-row {
    border-top: 1px solid var(--rh-border);
}

.reyohoho-row-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
}

.reyohoho-row-title {
    display: flex;
    align-items: center;
    font-size: 13px;
    font-weight: 500;
    color: var(--rh-text);
    flex-wrap: wrap;
    gap: 2px 6px;
}

.reyohoho-experiment {
    font-size: 11px;
    color: var(--rh-text-2);
    font-weight: 400;
}

.reyohoho-row-desc {
    font-size: 12px;
    color: var(--rh-text-2);
}

/* ---------- Server picker ---------- */

.reyohoho-server {
    display: block;
    padding: 0;
}

.reyohoho-server-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    margin: 0;
    padding: 6px 10px;
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.15s ease;
}

.reyohoho-server-toggle:hover {
    background: var(--rh-hover);
}

.reyohoho-note-dismiss:focus-visible,
.reyohoho-help-toggle:focus-visible,
.reyohoho-server-close:focus-visible,
.reyohoho-panel-toggle:focus-visible,
.reyohoho-server-toggle:focus-visible {
    outline: 2px solid var(--rh-accent);
    outline-offset: -2px;
}

.reyohoho-server-summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px 8px;
    min-width: 0;
    font-size: 12px;
}

.reyohoho-server-name {
    color: var(--rh-text-2);
    overflow-wrap: anywhere;
}

.reyohoho-chevron {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    color: var(--rh-text-3);
    transition: transform 0.15s ease;
}

.reyohoho-panel-toggle[aria-expanded="true"] .reyohoho-chevron,
.reyohoho-server-toggle[aria-expanded="true"] .reyohoho-chevron {
    transform: rotate(180deg);
}

/* Check result: "NL · 1440p60 · 240 мс" with a status dot */
.reyohoho-meta {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    font-size: 12px;
    color: var(--rh-text-2);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.reyohoho-meta:empty {
    display: none;
}

.reyohoho-meta:not([data-status="idle"])::before {
    content: '';
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--rh-text-3);
}

.reyohoho-meta[data-status="ok"]::before {
    background: var(--rh-ok);
}

.reyohoho-meta[data-status="bad"] {
    color: var(--rh-bad);
}

.reyohoho-meta[data-status="bad"]::before {
    background: var(--rh-bad);
}

.reyohoho-meta[data-status="channel"]::before {
    background: var(--rh-warn);
}

.reyohoho-meta[data-status="checking"]::before {
    background: var(--rh-warn);
    animation: reyohoho-pulse 1s ease-in-out infinite;
}

@keyframes reyohoho-pulse {
    50% {
        opacity: 0.3;
    }
}

.reyohoho-server-picker {
    background: var(--rh-sunken);
    border-top: 1px solid var(--rh-border);
}

.reyohoho-server-tools {
    display: flex;
    gap: 5px;
    padding: 6px 8px;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
}

.reyohoho-scan-state {
    min-width: 0;
    display: flex;
    gap: 5px;
    flex: 1 1 100%;
    color: var(--rh-text-2);
    font-size: 11px;
    justify-content: space-between;
    align-items: center;
}

.reyohoho-scan-channel {
    color: var(--rh-text);
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.reyohoho-scan-progress { flex-shrink: 0; font-variant-numeric: tabular-nums; }

.reyohoho-server-close,
.reyohoho-refresh {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border: 1px solid #a970ff;
    border-radius: 6px;
    background: var(--rh-accent-soft);
    color: #d7bcff;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    padding: 5px 7px;
    cursor: pointer;
    flex: 1 1 auto;
    min-height: 28px;
}

.reyohoho-server-close {
    border-color: var(--rh-border-strong);
    color: var(--rh-text);
    background: var(--rh-hover);
}

.reyohoho-server-close:hover { background: var(--rh-accent-soft); color: var(--rh-accent-text); }
.reyohoho-refresh:hover:not(:disabled) { background: #6531a9; color: white; }
.reyohoho-refresh:disabled { opacity: .7; cursor: default; }
.reyohoho-server-close svg, .reyohoho-refresh svg { width: 14px; height: 14px; }
.reyohoho-refresh[aria-busy="true"] svg { animation: reyohoho-rotate 1s linear infinite; }
@keyframes reyohoho-rotate { to { transform: rotate(360deg); } }
.reyohoho-scan-help { margin: 0 10px 9px; color: var(--rh-text-2); font-size: 11px; }
.reyohoho-in-use .reyohoho-server-option-name::after {
    content: 'В работе';
    color: var(--rh-ok);
    margin-left: 5px;
    font-size: 11px;
}

.reyohoho-server-list {
    max-height: clamp(128px, 30vh, 232px);
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 2px 5px 5px;
    border-top: 1px solid var(--rh-border);
    scrollbar-width: thin;
    scrollbar-color: var(--rh-accent) var(--rh-sunken);
    scrollbar-gutter: stable;
}

/* Firefox uses the standard thin scrollbar. Chromium needs auto for rounded thumbs. */
@supports selector(::-webkit-scrollbar) {
    .reyohoho-server-list {
        scrollbar-width: auto;
        scrollbar-color: auto;
    }
    .reyohoho-server-list::-webkit-scrollbar { width: 9px; }
    .reyohoho-server-list::-webkit-scrollbar-track { background: var(--rh-sunken); }
    .reyohoho-server-list::-webkit-scrollbar-thumb {
        border: 2px solid transparent;
        border-radius: 10px;
        background: var(--rh-accent) padding-box;
    }
    .reyohoho-server-list::-webkit-scrollbar-thumb:hover { background-color: var(--rh-accent-hover); }
    .reyohoho-server-list::-webkit-scrollbar-thumb:active { background-color: var(--rh-accent-text); }
    .reyohoho-server-list::-webkit-scrollbar-button { display: none; }
}

.reyohoho-server-group {
    padding: 5px 6px 3px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--rh-text-3);
}

.reyohoho-server-option {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    margin: 0;
    padding: 5px 6px;
    background: none;
    border: 0;
    border-radius: 6px;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.15s ease;
    min-height: 29px;
    flex-shrink: 0;
}

.reyohoho-server-option:hover {
    background: var(--rh-hover);
}

.reyohoho-server-option:focus-visible {
    outline: 2px solid var(--rh-accent);
    outline-offset: -2px;
}

.reyohoho-server-option[aria-checked="true"] {
    background: var(--rh-accent-soft);
}

.reyohoho-radio {
    display: grid;
    place-items: center;
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    border: 2px solid var(--rh-border-strong);
    border-radius: 50%;
    transition: border-color 0.15s ease;
}

.reyohoho-server-option[aria-checked="true"] .reyohoho-radio {
    border-color: var(--rh-accent);
}

.reyohoho-server-option[aria-checked="true"] .reyohoho-radio::after {
    content: '';
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--rh-accent);
}

.reyohoho-server-option-text {
    display: flex;
    flex-direction: row;
    gap: 1px 6px;
    min-width: 0;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    flex: 1;
}

.reyohoho-server-option-name {
    font-size: 12px;
    font-weight: 500;
    color: var(--rh-text);
}

/* "proxy5 недоступен · получаем плейлист через proxy4" under the server row */
.reyohoho-server-fallback {
    display: block;
    margin: 0 10px 6px;
    font-size: 11px;
    line-height: 1.4;
    color: var(--rh-warn);
}

.reyohoho-server-fallback:empty {
    display: none;
}

.reyohoho-server-note {
    margin: 6px 8px 0;
    font-size: 11px;
    line-height: 1.4;
    color: var(--rh-text-3);
}

/* ---------- Toggle switch ---------- */

.reyohoho-toggle {
    position: relative;
    display: inline-block;
    width: 36px;
    height: 20px;
    flex-shrink: 0;
    cursor: pointer;
}

.reyohoho-toggle input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
}

.reyohoho-toggle-slider {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.18);
    pointer-events: none;
    transition: background-color 0.15s ease, box-shadow 0.15s ease;
}

.reyohoho-toggle-slider::before {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
    transition: transform 0.15s ease;
}

.reyohoho-toggle:hover .reyohoho-toggle-slider {
    background: rgba(255, 255, 255, 0.26);
}

.reyohoho-toggle input:checked + .reyohoho-toggle-slider {
    background: var(--rh-accent);
}

.reyohoho-toggle:hover input:checked + .reyohoho-toggle-slider {
    background: var(--rh-accent-hover);
}

.reyohoho-toggle input:checked + .reyohoho-toggle-slider::before {
    transform: translateX(16px);
}

.reyohoho-toggle input:focus-visible + .reyohoho-toggle-slider {
    box-shadow: 0 0 0 2px var(--rh-surface), 0 0 0 4px var(--rh-accent);
}

/* ---------- VAFT test button (dev builds) ---------- */

.reyohoho-vaft-test-btn {
    width: 100%;
    margin-top: 8px;
    padding: 6px 10px;
    background: var(--rh-accent-soft);
    border: 1px solid rgba(145, 71, 255, 0.35);
    border-radius: 6px;
    color: var(--rh-accent-text);
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease;
}

.reyohoho-vaft-test-btn:hover {
    border-color: rgba(145, 71, 255, 0.6);
}

.reyohoho-vaft-test-btn:disabled {
    color: var(--rh-warn);
    border-color: rgba(255, 179, 26, 0.35);
    background: rgba(255, 179, 26, 0.1);
    cursor: not-allowed;
}

/* One row of links, moved to the top when there is no active goal. */
.reyohoho-links,
.reyohoho-links a,
.reyohoho-tribute {
    display: flex;
    align-items: center;
}

.reyohoho-links {
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 2px;
    padding: 3px 6px;
    font-size: 12px;
    font-weight: 500;
    color: var(--rh-text-2);
    border-top: 1px solid var(--rh-border);
}

.reyohoho-links a {
    min-height: 28px;
    min-width: 26px;
    padding: 0 4px;
    gap: 3px;
    border-radius: 4px;
    justify-content: center;
    color: inherit;
    text-decoration: none;
}

.reyohoho-links a:hover {
    background: var(--rh-hover);
    color: var(--rh-text);
}

.reyohoho-links a:focus-visible,
.reyohoho-goal:focus-visible,
.reyohoho-sponsor:focus-visible,
.reyohoho-refresh:focus-visible {
    outline: 2px solid var(--rh-accent-text);
    outline-offset: -2px;
}

.reyohoho-tg-icon,
.reyohoho-support-link svg {
    width: 15px;
    height: 15px;
    flex-shrink: 0;
}
.reyohoho-tg-icon { color: #54bafa; }
.reyohoho-support-link[data-via="boosty"] svg { color: var(--rh-boosty); }
.reyohoho-support-heading { display: none; }

.reyohoho-tribute {
    background: var(--rh-sunken);
    border: 1px solid var(--rh-border-strong);
    border-radius: 6px;
    overflow: hidden;
    white-space: nowrap;
}
.reyohoho-tribute-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0 5px;
    font-weight: 600;
    color: var(--rh-text);
}
.reyohoho-heart-icon {
    width: 12px;
    height: 12px;
    color: #ff799c;
}
.reyohoho-tribute a {
    min-height: 26px;
    padding: 0 5px;
    border-radius: 0;
    border-left: 1px solid var(--rh-border-strong);
    color: var(--rh-accent-text);
}
.reyohoho-tribute a svg { width: 13px; height: 13px; }
.reyohoho-tribute a:hover { background: var(--rh-accent-soft); color: var(--rh-text); }

.reyohoho-support-card { padding: 4px 9px; }
.reyohoho-support-card .reyohoho-links {
    display: grid;
    grid-template-columns: auto 1fr;
    row-gap: 0;
    padding: 0;
    border: 0;
}
.reyohoho-support-card .reyohoho-support-heading {
    display: block;
    grid-column: 1 / -1;
    grid-row: 1;
    padding-right: 77px;
}
.reyohoho-support-card .reyohoho-tg-link { grid-column: 2; grid-row: 1; justify-self: end; }
.reyohoho-support-card .reyohoho-tribute { justify-self: end; }

@container rh-settings (max-width: 326px) {
    .reyohoho-links > a { padding-inline: 2px; }
}
@container rh-settings (max-width: 307px) {
    .reyohoho-proxy-settings > .reyohoho-links .reyohoho-tribute a svg { display: none; }
}
@container rh-settings (max-width: 286px) {
    .reyohoho-header { padding-inline: 6px; gap: 4px; }
    .reyohoho-brand { flex-direction: column; gap: 0; line-height: 1.1; }
    .reyohoho-header .reyohoho-proxy-status { padding-inline: 5px; }
    .reyohoho-row-title { font-size: 12px; }
    .reyohoho-irc-status { padding-inline: 4px; }
    .reyohoho-server-summary, .reyohoho-meta { font-size: 11px; }
    .reyohoho-server-summary { column-gap: 5px; }
    .reyohoho-links { padding-inline: 3px; font-size: 11px; }
    .reyohoho-links > a { padding-inline: 1px; gap: 2px; }
    .reyohoho-tribute-label { padding-inline: 3px; gap: 2px; }
    .reyohoho-tribute a { min-width: 24px; padding-inline: 3px; }
    .reyohoho-tribute a svg { display: none; }
}

@media (prefers-reduced-motion: reduce) {
    .reyohoho-proxy-settings *,
    .reyohoho-proxy-settings *::before,
    .reyohoho-proxy-settings *::after {
        transition: none !important;
        animation: none !important;
    }
}
`;
    if (document.head) {
        document.head.appendChild(style);
    } else {
        document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
    }
})();

// ============================================
// ReYohoho Twitch Proxy - Proxy Checker
// ============================================

// Read only already-granted origins; a readable empty jar is not a permission failure.
async function getTwitchAuthCookie(cookies, permissions) {
    let readable = false, lastError, found = null;
    const origins = [];
    for (const url of ['https://www.twitch.tv/', 'https://twitch.tv/']) {
        const result = { origin: url, lookup: 'not-checked', granted: null };
        origins.push(result);
        if (found) continue;
        try {
            const cookie = await cookies.get({ url, name: 'auth-token' });
            readable = true;
            result.lookup = cookie?.value ? 'present' : 'absent';
            if (cookie?.value) found = cookie;
        } catch (error) { result.lookup = 'error'; lastError = error; }
    }
    // Record only outcomes and relevant grants, never cookie objects or arbitrary browser errors.
    try {
        if (globalThis.__rteDiagnostics) {
            let apiGranted = null;
            if (permissions?.contains) {
                try { apiGranted = await permissions.contains({ permissions: ['cookies'] }); } catch (_) {}
                for (const result of origins) {
                    try { result.granted = await permissions.contains({ origins: [result.origin + '*'] }); } catch (_) {}
                }
            }
            const state = { result: found ? 'present' : readable ? 'absent' : 'unreadable', apiGranted, origins, checkedAt: Date.now() };
            globalThis.__rteDiagnostics.sessionAccess = state;
            globalThis.__rteDiagnostics.record('session.access', state);
        }
    } catch (_) {}
    if (!readable) throw lastError;
    return found;
}

// A ReYohoho server is usable when /proxy/status answers and its playlist
// builds aren't at the in-flight cap: past it the server answers playlists
// with 503 at once, while plain relays (the old HEAD google.com check) still pass.
async function checkSingleProxy(proxyUrl, timeout = PROXY_CHECK_TIMEOUT, signal, info = {}) {
    const started = Date.now();
    console.log(`[ReYohoho] Checking proxy: ${proxyUrl}`);
    const controller = new AbortController();
    let selectionAborted = false;
    const abortForSelection = () => {
        selectionAborted = true;
        controller.abort(signal.reason);
    };
    if (signal) {
        if (signal.aborted) abortForSelection();
        else signal.addEventListener('abort', abortForSelection, { once: true });
    }
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
        const response = await fetch(proxyUrl + "proxy/status", {
            cache: "no-store",
            mode: "cors",
            signal: controller.signal
        });
        info.code = response.status;
        const status = response.ok && validRelayResponse(proxyUrl, response) ? await response.json() : null;
        if (selectionAborted) return false;

        const load = status && status.overload;
        // 90%: a sample at the cap misses the 503s right after it, the cap is hit in bursts.
        const overloaded = !!load && load.inflight >= load.maxInflight * 0.9;
        info.overloaded = overloaded;
        if (Number.isFinite(load?.inflight) && Number.isFinite(load?.maxInflight)) {
            info.load = { inflight: load.inflight, maxInflight: load.maxInflight };
        }
        const isAvailable = !!status && !overloaded;
        console.log(`[ReYohoho] Proxy ${proxyUrl} status: ${isAvailable ? "Available" : "Unavailable"} (${response.status}${load ? `, inflight ${load.inflight}/${load.maxInflight}` : ""})`);
        return isAvailable;
    } catch (error) {
        if (selectionAborted) return false;
        info.timeout = controller.signal.aborted;
        console.error(`[ReYohoho] Proxy ${proxyUrl} check failed:`, error.name, error.message);
        return false;
    } finally {
        info.ms = Date.now() - started;
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', abortForSelection);
    }
}

// Starts ordered probes 100ms apart so a quick preferred result avoids needless checks.
function staggeredChecks(items, check) {
    const controller = new AbortController();
    const timers = [];
    const checks = items.map((item, index) => new Promise((resolve) => {
        const start = () => {
            timers[index] = undefined;
            if (controller.signal.aborted) return resolve();
            check(item, controller.signal).then(resolve);
        };
        if (index) timers[index] = setTimeout(start, index * 100);
        else start();
    }));
    return {
        checks,
        cancel() {
            controller.abort('rte-proxy-selected');
            for (const timer of timers) if (timer !== undefined) clearTimeout(timer);
        }
    };
}

// nginx serves the same static bytes at every Quality entry. A status JSON can
// fit on a stalled route, so hold the timeout through the last byte.
const TRANSFER_BYTES = 50 * 1024;
const TRANSFER_SHA256 = '3371533d519c73e4e54aa8de9546db3e4cfa432f0caa9fccdd92ea25253a4262';
const TRANSFER_TTL = 10 * 60 * 1000;
const transferPassed = new Map();

async function transferStamp(base, save) {
    const key = 'rteTransferV1:' + base;
    const store = globalThis.browser?.storage?.local || globalThis.chrome?.storage?.local;
    if (save !== undefined) transferPassed.set(base, save);
    try {
        if (save !== undefined) {
            if (store) await store.set({ [key]: save });
            else globalThis.localStorage?.setItem(key, String(save));
        } else if (!transferPassed.has(base)) {
            const stamp = store ? (await store.get([key]))[key] : globalThis.localStorage?.getItem(key);
            if (stamp) transferPassed.set(base, Number(stamp));
        }
    } catch (_) { /* Private windows may only support the in-memory cache. */ }
    return transferPassed.get(base);
}

async function checkTransfer(base, signal, failures, timeout = 3500) {
    const age = Date.now() - await transferStamp(base);
    if (signal?.aborted) return false;
    if (age >= 0 && age < TRANSFER_TTL) return true;
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeout);
    let received = 0;
    try {
        const response = await fetch(base + 'proxy/transfer', {
            signal: ctrl.signal, credentials: 'omit', cache: 'no-store', redirect: 'error', mode: 'cors'
        });
        if (response.status !== 200 || !validRelayResponse(base, response)) throw Error('status');
        const length = response.headers.get('Content-Length');
        if (length != null && Number(length) !== TRANSFER_BYTES) throw Error('length');
        const reader = response.body.getReader();
        const bytes = new Uint8Array(TRANSFER_BYTES);
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (received + value.length > bytes.length) throw Error('length');
            bytes.set(value, received);
            received += value.length;
        }
        if (received !== bytes.length) throw Error('length');
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const sha = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
        if (sha !== TRANSFER_SHA256 || ctrl.signal.aborted) throw Error('digest');
        clearTimeout(timer);
        await transferStamp(base, Date.now());
        return true;
    } catch (_) {
        if (!signal?.aborted) failures.push({ base, received, timeout: ctrl.signal.aborted });
        ctrl.abort('rte-proxy-selected');
        return false;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

async function findAvailableProxy(servers = PROXY_SERVERS, onResult, manual = false) {
    const failed = new Set(), transferFailures = [];
    function reject(base) {
        failed.add(base);
        proxyRetryAt.set(base, Date.now() + 30000);
        return null;
    }
    async function status(base, signal, index) {
        const ok = (await statusSample(base, signal, index ? 1500 : PROXY_CHECK_TIMEOUT))?.ok;
        if (signal.aborted) return null;
        return ok ? base : reject(base);
    }

    async function verified(base, signal) {
        const sample = await transferSample(base, signal);
        if (sample && !sample.ok) transferFailures.push({ base, received: sample.received, timeout: sample.timeout });
        return sample?.ok;
    }
    // Only the winner of the lightweight checks downloads a test file.
    let { value: selected } = await firstWorkingRoute(servers, status, manual);
    if (selected && !await verified(selected, null)) {
        reject(selected);
        // A genuine body failure justifies checking spare routes concurrently.
        const remaining = servers.filter(base => !failed.has(base));
        const result = await firstWorkingRoute(remaining, async (base, signal, index) => {
            if (!await status(base, signal, index)) return null;
            const ok = await verified(base, signal);
            if (signal.aborted) return null;
            return ok ? base : reject(base);
        }, false, 2);
        selected = result.value;
    }
    if (selected) proxyRetryAt.delete(selected);
    try { onResult?.({ selected, failed: failed.size, candidates: servers.length, transferFailures }); } catch (_) {}
    return selected;
}

// Third-party provider for live playlists: the picked one while it answers,
// any of them (picked first) when no ReYohoho server is usable. null = the
// ReYohoho server takes live too, or with none, Twitch directly.
// Drops don't count through them: they build the master with their own token.
async function findLiveProvider(picked, reyohohoBase) {
    const order = PROXY_PROVIDERS
        .filter((p) => p.live && (p === picked || !reyohohoBase))
        .sort((a, b) => (b === picked) - (a === picked));
    const scheduled = staggeredChecks(order, (provider, signal) => playlistSample(provider, null, null, signal));
    try {
        for (let i = 0; i < order.length; i++) {
            const r = await scheduled.checks[i];
            // 404 = up, only the probe channel is offline; 403/429/5xx/no answer = can't serve us
            if (r.ok || r.code === 404) return order[i];
            console.warn(`[ReYohoho] Live provider ${order[i].id} unavailable (${r.code})`);
        }
        return null;
    } finally {
        scheduled.cancel();
    }
}



// One instance in the extension background, or in this userscript document.
// Never retain a master playlist, Twitch credentials or signed segment URLs.
const healthCache = new Map();
const healthPending = new Map();
const HEALTH_TTL = 15000;
const FAILURE_TTL = 30000;
const PLAYLIST_TTL = 5 * 60000;

function healthSample(key) {
    const sample = healthCache.get(key);
    if (!sample) return null;
    if (Date.now() < sample.expires) return sample;
    healthCache.delete(key);
    return null;
}

// A cancelled background race must not cancel a check the picker still needs.
async function measureOnce(key, ttl, signal, run) {
    if (signal?.aborted) return null;
    const cached = healthSample(key);
    if (cached) return cached;
    let task = healthPending.get(key);
    if (!task) {
        const ctrl = new AbortController();
        task = { ctrl, users: 0 };
        healthPending.set(key, task);
        task.promise = (async () => {
            try {
                const value = await run(ctrl.signal);
                if (ctrl.signal.aborted || !value) return null;
                const at = Date.now();
                const sample = { ...value, at, expires: at + (value.ok ? ttl : FAILURE_TTL) };
                if (healthCache.size >= 256) healthCache.delete(healthCache.keys().next().value);
                healthCache.set(key, sample);
                return sample;
            } finally {
                if (healthPending.get(key) === task) healthPending.delete(key);
            }
        })();
    }
    task.users++;
    let abort;
    try {
        if (!signal) return await task.promise;
        const cancelled = new Promise(resolve => {
            abort = () => resolve(null);
            signal.addEventListener('abort', abort, { once: true });
        });
        return await Promise.race([task.promise, cancelled]);
    } finally {
        if (abort) signal.removeEventListener('abort', abort);
        if (!--task.users && healthPending.get(key) === task) {
            healthPending.delete(key);
            task.ctrl.abort('rte-proxy-selected');
        }
    }
}

function statusSample(base, signal, timeout = PROXY_CHECK_TIMEOUT) {
    return measureOnce('status:' + base, HEALTH_TTL, signal, async shared => {
        const info = {};
        const ok = await checkSingleProxy(base, timeout, shared, info);
        if (!shared.aborted && !ok) proxyRetryAt.set(base, Date.now() + FAILURE_TTL);
        return { ...info, ok };
    });
}

async function transferSample(base, signal) {
    // The persistent stamp owns the 10-minute TTL. Never extend it by reading it.
    if (!transferPassed.has(base) || Date.now() - transferPassed.get(base) >= TRANSFER_TTL) {
        if (healthCache.get('transfer:' + base)?.ok) healthCache.delete('transfer:' + base);
    }
    return measureOnce('transfer:' + base, TRANSFER_TTL, signal, async shared => {
        const failures = [];
        const ok = await checkTransfer(base, shared, failures);
        if (!shared.aborted && !ok) proxyRetryAt.set(base, Date.now() + FAILURE_TTL);
        return ok ? { ok, received: TRANSFER_BYTES, verifiedAt: transferPassed.get(base) }
            : { ok, ...failures[0] };
    });
}

function playlistKey(id, channel) {
    return 'playlist:' + id + ':' + channel;
}

function playlistSample(provider, channel, readAuth, signal) {
    return measureOnce(playlistKey(provider.id, channel || '@control'), PLAYLIST_TTL, signal, async shared => {
        const auth = canSendTwitchAuth(provider.base) && readAuth ? await readAuth() : '';
        return checkProxyProvider(provider, channel || PROVIDER_CHECK_CHANNEL, auth, shared);
    });
}

// A successful control stream only proves reachability, never the watched stream's quality.
const recoveryChecks = new Map();
async function measureProvider(provider, channel, readAuth, force = false) {
    // A user click bypasses every TTL, including the saved 50 KiB stamp.
    // The automatic watchdog is still rate limited. In-flight probes are shared.
    const manual = force === 'manual';
    const recovery = force === true && provider.base
        && Date.now() - (recoveryChecks.get(provider.base) || 0) >= FAILURE_TTL;
    if (manual || recovery) {
        if (recovery) recoveryChecks.set(provider.base, Date.now());
        healthCache.delete(playlistKey(provider.id, channel || '@control'));
        if (manual) healthCache.delete(playlistKey(provider.id, '@control'));
        if (provider.base) {
            healthCache.delete('status:' + provider.base);
            healthCache.delete('transfer:' + provider.base);
            await transferStamp(provider.base, 0);
        }
    }
    const result = { channel, id: provider.id };
    if (provider.base) {
        const status = await statusSample(provider.base);
        Object.assign(result, { load: status.load, statusMs: status.ms, statusAt: status.at });
        if (!status.ok) return { ...result, ok: false, stage: status.overloaded ? 'load' : 'status', code: status.code, timeout: status.timeout, expires: status.expires };
        const transfer = await transferSample(provider.base);
        result.received = transfer.received;
        if (!transfer.ok) return { ...result, ok: false, stage: 'transfer', timeout: transfer.timeout, expires: transfer.expires };
        result.verifiedAt = transfer.verifiedAt;
    }
    const master = await playlistSample(provider, channel, channel ? readAuth : null);
    if (!master) return null; // account changed while the playlist was in flight
    if (!master.ok && channel && channel !== PROVIDER_CHECK_CHANNEL && master.code >= 400 && master.code < 500) {
        const control = await playlistSample(provider, null, null);
        if (control.ok) return { ...result, ok: false, stage: 'channel', code: master.code, expires: master.expires };
    }
    const recheckAt = provider.base ? Math.min(result.statusAt + HEALTH_TTL, result.verifiedAt + TRANSFER_TTL) : master.expires;
    return { ...result, ...master, recheckAt, quality: channel ? master.quality : null,
        stage: master.ok ? 'ready' : 'playlist' };
}

// Compare only fully checked first-party routes for the exact channel.
// Prefer higher resolution, then fps, then playlist latency. Keep the current
// route on small timing fluctuations, with DDG as the last resort.
function bestChannelRoute(channel, current, forRecheck = false) {
    if (!channel) return null;
    const candidates = [];
    for (const provider of PROXY_PROVIDERS) {
        const base = provider.base;
        if (!base) continue;
        const status = healthSample('status:' + base);
        const transfer = healthSample('transfer:' + base);
        const master = healthSample(playlistKey(provider.id, channel));
        if (!master?.ok || status?.ok === false || transfer?.ok === false) continue;
        // A warm playlist can suggest the next candidate, but it can never
        // change routing until the independent health checks are fresh too.
        if (!forRecheck && (!status || !transfer || Date.now() - transfer.verifiedAt >= TRANSFER_TTL)) continue;
        const [, height, fps] = /^(\d+)p(\d*)$/.exec(master.quality || '') || [];
        candidates.push({ base, height: Number(height) || 0, fps: Number(fps) || 0, ms: master.ms });
    }
    candidates.sort((a, b) => Number(a.base === DDG_RELAY) - Number(b.base === DDG_RELAY)
        || b.height - a.height || b.fps - a.fps || a.ms - b.ms);
    const best = candidates[0];
    const active = candidates.find(item => item.base === current);
    if (active && current !== DDG_RELAY && active.height === best.height && active.fps === best.fps
        && active.ms <= best.ms + 100) return current;
    return best?.base || null;
}


// A complete scan can take longer than the 15 s load TTL. Revalidate the
// strongest warm candidate before letting a later, lower-resolution reply win.
async function confirmChannelRoute(channel, current) {
    const candidate = bestChannelRoute(channel, current, true);
    if (candidate) {
        const status = await statusSample(candidate);
        if (status.ok) await transferSample(candidate);
    }
    return bestChannelRoute(channel, current);
}


// Fixed links only. Text from the public goal feed is inserted with textContent.
const BOOSTY_PAGE = 'https://boosty.to/sentryward';
const SUPPORT_LINKS = [
    ['boosty', 'Boosty', 'Подписка', BOOSTY_PAGE + '/purchase/3653268?ssource=DIRECT&share=subscription_link',
        '<path fill="currentColor" d="M13 1 4 14h6l-1 9 11-14h-7l2-8z"/>'],
    ['web', 'Tribute', 'На сайте', 'https://web.tribute.tg/s/1fZY',
        '<g fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M2.5 12h19"/></g>'],
    ['telegram', 'Tribute', 'В Telegram', 'https://t.me/tribute/app?startapp=s1fZY',
        '<path fill="currentColor" d="M21 3 2 10.4c-1.1.5-1.1 1.1-.1 1.4l4.8 1.5L18 6.2c.5-.3.9-.1.5.3L9.3 15l-.4 4.9 2.8-2.7 5.3 3.9c1 .6 1.6.3 1.8-.9L22.3 4c.2-1.1-.4-1.4-1.3-1z"/>']
];

function supportLinks() {
    const [boosty, web, telegram] = SUPPORT_LINKS.map(([kind, name, label, href, icon]) => {
        const text = kind === 'boosty' ? name : kind === 'web' ? 'Сайт' : 'ТГ';
        return `<a class="reyohoho-support-link" data-via="${kind}" href="${href}" target="_blank" rel="noopener noreferrer"
                   aria-label="${name} · ${label}" title="${name} · ${label}">
            <svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${text}</span>
        </a>`;
    });
    return `${boosty}
        <span class="reyohoho-tribute" role="group" aria-label="Tribute">
            <span class="reyohoho-tribute-label"><svg class="reyohoho-heart-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 14.2 6.9 13.2C3.1 9.8.6 7.5.6 4.7.6 2.4 2.4.6 4.7.6c1.3 0 2.5.6 3.3 1.5C8.8 1.2 10 .6 11.3.6c2.3 0 4.1 1.8 4.1 4.1 0 2.8-2.5 5.1-6.3 8.5L8 14.2z"/></svg>Tribute</span>${web}${telegram}
        </span>`;
}

function placeSupportLinks(panel, top) {
    const links = panel.querySelector('.reyohoho-links');
    const target = top ? panel.querySelector('.reyohoho-support-card') : panel;
    if (links.parentElement !== target) target.appendChild(links);
}

function openBoostyGoal(payload) {
    if (!Array.isArray(payload?.data)) throw Error('Invalid goal feed');
    let best = null;
    for (const goal of payload.data) {
        if (!goal || goal.finishTime != null || !(Number(goal.targetSum) > 0)) continue;
        const priority = Number(goal.priority) || 0;
        const created = Number(goal.createdAt) || 0;
        const target = Number(goal.currencyTargetSums?.RUB ?? goal.targetSum);
        const current = Number(goal.currencyCurrentSums?.RUB ?? goal.currentSum ?? 0);
        if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(current) || current < 0) continue;
        if (best && (priority < best.priority || (priority === best.priority && created <= best.created))) continue;
        const line = String(goal.description || '').trim().split('\n')[0].trim();
        const title = line.replace(/^[a-zA-Z][^/]*\/(?=[А-Яа-яЁё])/, '');
        best = { title: title || 'Поддержать проект', current, target, priority, created };
    }
    return best;
}

let goalCache = null, goalRetryAt = 0, goalRequest = null;
async function loadBoostyGoal() {
    if (Date.now() < goalRetryAt) return goalCache;
    if (goalRequest) return goalRequest;
    goalRequest = (async () => {
        for (const host of ['proxy6', 'proxy4']) {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 3500);
            try {
                const url = 'https://' + host + '.rte.net.ru/proxy/boosty-goals';
                const options = { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: ctrl.signal };
                const response = typeof content !== 'undefined' && content.fetch
                    ? await content.fetch(url, options) : await fetch(url, options);
                if (!response.ok) continue;
                goalCache = openBoostyGoal(await response.json());
                goalRetryAt = Date.now() + 15 * 60000;
                return goalCache;
            } catch (_) { /* Try the other Quality origin. */ }
            finally { clearTimeout(timer); }
        }
        goalCache = null;
        goalRetryAt = Date.now() + 60000;
        return null;
    })();
    try { return await goalRequest; }
    finally { goalRequest = null; }
}

function renderSupport(panel, goal) {
    const card = panel.querySelector('.reyohoho-goal');
    placeSupportLinks(panel, !goal);
    card.hidden = !goal;
    panel.querySelector('.reyohoho-support-card').hidden = !!goal;
    if (!goal) return;
    const percent = Math.round(goal.current * 100 / goal.target);
    const rubles = sum => Math.floor(sum).toLocaleString('ru-RU') + ' ₽';
    const name = card.querySelector('.reyohoho-goal-name');
    name.textContent = goal.title;
    name.title = goal.title;
    card.querySelector('progress').value = Math.min(100, 100 * goal.current / goal.target);
    card.querySelector('.reyohoho-goal-percent').textContent = percent + '%';
    card.querySelector('.reyohoho-goal-sums').textContent = rubles(goal.current) + ' из ' + rubles(goal.target);
}

// A response from a previous opening must not change the current panel.
const pendingPromotions = new WeakMap();
async function choosePromotion(panel, adEnabled) {
    pendingPromotions.delete(panel);
    const sponsor = panel.querySelector('.reyohoho-sponsor');
    const support = panel.querySelector('.reyohoho-promo-support');
    if (adEnabled == null) {
        panel.dataset.promo = 'pending';
        sponsor.hidden = support.hidden = true;
        placeSupportLinks(panel, false);
        return;
    }
    panel.dataset.adEnabled = String(adEnabled === true);
    function show(goal) {
        const showSponsor = adEnabled === true && (!goal || Math.random() < 0.5);
        panel.dataset.promo = showSponsor ? 'sponsor' : 'support';
        sponsor.hidden = !showSponsor;
        support.hidden = showSponsor;
        if (showSponsor) placeSupportLinks(panel, false);
        else renderSupport(panel, goal);
    }
    if (Date.now() < goalRetryAt) return show(goalCache);
    show(null);
    pendingPromotions.set(panel, show);
    const goal = await loadBoostyGoal();
    if (pendingPromotions.get(panel) !== show) return;
    pendingPromotions.delete(panel);
    if (goal) show(goal);
}

// ============================================
// ReYohoho Twitch Proxy - UI Panel
// ============================================

// @include constants.js

// Status pill text; its colored dot comes from CSS (data-status).
function getStatusText(status) {
    switch (status) {
        case 'active': return 'Активен';
        case 'ready': return 'Готов';
        case 'checking': return 'Проверка';
        case 'disabled': return 'Выключен';
        case 'unavailable': return 'Недоступен';
        case 'direct': return 'Напрямую';
        case 'error': return 'Ошибка';
        default: return 'Ожидание';
    }
}

// Compute display state for the IRC proxy section: respects the user toggle,
// the cached availability flag, and the master extension switch.
function getIrcProxyDisplay(extensionEnabled, ircProxy) {
    const enabled = !!(ircProxy && ircProxy.enabled);
    const available = !ircProxy || ircProxy.available !== false;

    let badgeStatus;
    let badgeText;
    if (!extensionEnabled) {
        badgeStatus = 'disabled';
        badgeText = 'Выключен';
    } else if (!enabled) {
        badgeStatus = 'disabled';
        badgeText = 'Выключен';
    } else if (!available) {
        badgeStatus = 'unavailable';
        badgeText = 'Напрямую';
    } else {
        badgeStatus = 'active';
        badgeText = 'Активен';
    }

    return { enabled, available, badgeStatus, badgeText };
}

// One provider health check for the picker: { status: idle|checking|ok|bad, text }.
// Quality is shown only when it was measured on the stream being watched.
function providerCheckView(check, channel) {
    if (!check || check.channel !== channel || check.expires <= Date.now()) return { status: 'idle', text: '' };
    if (check.checking) return { status: 'checking', text: 'Проверка…' };
    const details = [];
    if (check.load) details.push('Занято ' + check.load.inflight + ' из ' + check.load.maxInflight);
    if (check.verifiedAt) details.push('50 КиБ проверены');
    const title = details.join(' · ');
    if (check.stage === 'load') return { status: 'bad', text: 'Перегружен' + (check.load ? ' · ' + check.load.inflight + '/' + check.load.maxInflight : ''), title };
    if (check.stage === 'transfer') {
        const size = (Math.floor((check.received || 0) * 10 / 1024) / 10).toLocaleString('ru-RU');
        const text = check.received === 51200 ? 'Ошибка проверки файла'
            : (check.timeout ? 'Таймаут' : 'Обрыв') + ' · ' + size + ' из 50 КиБ';
        return { status: 'bad', text, title: 'Получено ' + (check.received || 0) + ' из 51 200 байт' };
    }
    if (check.stage === 'error') return { status: 'bad', text: 'Не удалось проверить' };
    if (check.stage === 'channel') return { status: 'channel', text: 'Стрим недоступен · ' + check.code, title: 'На тестовом канале сервер ответил' };
    if (!check.ok) {
        if (check.timeout) return { status: 'bad', text: check.stage === 'status' ? 'Таймаут сервера' : 'Таймаут плейлиста', title };
        const text = check.code === 200 ? 'Некорректный ответ' : check.code ? 'Недоступен · ' + check.code : 'Нет ответа';
        return { status: 'bad', text, title };
    }
    const parts = channel ? [check.country || '—'] : ['Тест', check.country || '—'];
    if (check.quality && channel) parts.push(check.quality);
    parts.push(check.ms + ' мс');
    return { status: 'ok', text: parts.join(' · '), title };
}

// Notice when the playlist comes from a different server: the picked server
// (or, on auto, every ReYohoho one) didn't answer, so name what serves it now.
// '' = nothing to say. `status` = background proxy status, `current` = provider in use.
function fallbackNotice(selected, current, status) {
    let via;
    if (status === 'direct') via = 'напрямую через Twitch';
    else if (status === 'active' && current && current !== selected && (selected.id !== 'auto' || current.live)) via = 'через ' + current.label;
    else return '';
    const who = status === 'direct' ? 'Все прокси недоступны' : selected.id === 'auto' ? 'Серверы ReYohoho недоступны' : selected.label + ' недоступен';
    return who + ' · получаем плейлист ' + via + (status === 'active' && current.live ? ' · Drops не засчитываются' : '');
}

// Server picker: summary row and list. `state` = callbacks.getProviderState():
// { id, checks, currentId (provider in use), status, channel }.
function renderProviderSection(panel, state) {
    const root = panel.querySelector('.reyohoho-server');
    if (!root || !state) return;
    const selected = getProxyProvider(state.id);
    const refresh = root.querySelector('.reyohoho-refresh');
    const pending = state.scan?.pending.size || 0;
    const unavailable = !state.enabled || state.directChannel;
    refresh.disabled = !!(pending || unavailable);
    refresh.setAttribute('aria-busy', String(pending > 0));
    const channelLabel = root.querySelector('.reyohoho-scan-channel');
    const progress = root.querySelector('.reyohoho-scan-progress');
    const label = state.channel ? '#' + state.channel : 'Тест · ' + PROVIDER_CHECK_CHANNEL;
    const message = !state.enabled ? 'Прокси выключен' : state.directChannel ? 'Напрямую через Twitch'
        : pending ? 'Проверено ' + (state.scan.total - pending) + ' из ' + state.scan.total
        : state.scan?.finishedAt ? 'Готово в ' + new Date(state.scan.finishedAt).toLocaleTimeString('ru-RU')
        : 'Статусы серверов';
    if (channelLabel.textContent !== label) channelLabel.textContent = label;
    if (progress.textContent !== message) progress.textContent = message;
    const help = root.querySelector('.reyohoho-scan-help');
    const hint = !state.channel ? 'Проверяем доступность на тестовом стриме. Качество появится на канале.'
        : selected.id === 'auto' ? 'Авто сравнивает качество и скорость. Новый сервер используется при следующем запросе плейлиста.'
        : 'Если выбранный сервер недоступен, плеер получит плейлист через резервный.';
    if (help.textContent !== hint) help.textContent = hint;
    const current = PROXY_PROVIDERS.find((p) => p.id === state.currentId);
    const shown = selected.id === 'auto' ? current : selected;
    const view = shown ? providerCheckView(state.checks[shown.id], state.channel) : { status: 'idle', text: '' };
    root.querySelector('.reyohoho-server-name').textContent = selected.id === 'auto' && shown ? 'Авто · ' + shown.label : selected.label;
    const notice = root.querySelector('.reyohoho-server-fallback');
    const noticeText = state.directChannel ? 'Для этого канала плейлист загружается напрямую с Twitch'
        : fallbackNotice(selected, current, state.status);
    if (notice && notice.textContent !== noticeText) notice.textContent = noticeText; // unchanged text isn't re-announced
    const meta = root.querySelector('.reyohoho-server-toggle .reyohoho-meta');
    meta.textContent = view.text;
    meta.dataset.status = view.status;
    meta.title = view.title || '';
    root.querySelectorAll('.reyohoho-server-option').forEach((option) => {
        const id = option.dataset.id;
        const v = id === 'auto'
            ? { status: 'idle', text: shown && selected.id === 'auto' ? 'Сейчас ' + shown.label : 'По качеству и задержке' }
            : providerCheckView(state.checks[id], state.channel);
        const optionMeta = option.querySelector('.reyohoho-meta');
        optionMeta.textContent = v.text;
        optionMeta.dataset.status = v.status;
        optionMeta.title = v.title || '';
        option.classList.toggle('reyohoho-in-use', !unavailable && id === current?.id && state.status === 'active');
        option.setAttribute('aria-checked', String(id === selected.id));
        option.tabIndex = id === selected.id ? 0 : -1;
    });
}

function serverOptionsHtml(providers) {
    return providers.map((p) => `
        <button type="button" role="radio" class="reyohoho-server-option" data-id="${p.id}" aria-checked="false" tabindex="-1">
          <span class="reyohoho-radio" aria-hidden="true"></span>
          <span class="reyohoho-server-option-text">
            <span class="reyohoho-server-option-name">${p.label}</span>
            <span class="reyohoho-meta" data-status="idle"></span>
          </span>
        </button>`).join('');
}

function updateProviderInPanels(state) {
    document.querySelectorAll('.reyohoho-proxy-settings').forEach((panel) => renderProviderSection(panel, state));
}

function setPanelCompact(panel, compact) {
    const button = panel.querySelector('.reyohoho-panel-toggle');
    const label = compact ? `Развернуть ReYohoho v${VERSION}` : 'Свернуть ReYohoho';
    panel.classList.toggle('reyohoho-compact', compact);
    button.setAttribute('aria-expanded', String(!compact));
    button.setAttribute('aria-label', label);
    button.title = label;
}

async function setupDiagnosticId(panel, getId) {
    const field = panel.querySelector('.reyohoho-diag-id');
    const button = panel.querySelector('.reyohoho-diag-copy');
    const status = panel.querySelector('.reyohoho-diag-status');
    button.disabled = true;
    let timer, lastMessage = '';
    const copy = async () => {
        let message;
        try {
            await navigator.clipboard.writeText(field.value);
            message = 'Diag ID скопирован';
        } catch (_) {
            field.focus(); field.select();
            message = 'Не удалось скопировать. ID выделен — скопируйте вручную';
        }
        clearTimeout(timer);
        status.textContent = message === lastMessage ? message + ' ' : message;
        lastMessage = status.textContent;
        timer = setTimeout(() => { status.textContent = ''; }, 5000);
    };
    field.id = 'reyohoho-diag-' + createDiagnosticId();
    button.setAttribute('command', '--copy');
    button.setAttribute('commandfor', field.id);
    if ('CommandEvent' in window) field.addEventListener('command', copy);
    else button.addEventListener('click', copy);
    try {
        const id = await getId?.();
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) throw Error('Unavailable ID');
        field.value = id;
        button.disabled = false;
    } catch (_) { field.value = 'Недоступен'; }
}

function createSettingsPanel(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    const { onExtensionToggle, onVaftToggle, onIrcProxyToggle, onHideAudioOnlyToggle, onStableLiveToggle } = callbacks;
    const irc = getIrcProxyDisplay(extensionEnabled, ircProxy);
    const hideAudioOnlyEnabled = hideAudioOnly === true;
    
    const panel = document.createElement('div');
    panel.className = 'reyohoho-proxy-settings';
    panel.innerHTML = `
    <div class="reyohoho-header">
      <svg class="reyohoho-logo" viewBox="0 0 20 20" aria-hidden="true"><rect width="20" height="20" rx="6" fill="#9147ff"/><path d="M8 6.3v7.4c0 .4.44.64.77.42l5.6-3.7a.5.5 0 0 0 0-.84l-5.6-3.7A.5.5 0 0 0 8 6.3z" fill="#fff"/></svg>
      <span class="reyohoho-brand">
        <span class="reyohoho-title">ReYohoho</span>
        <span class="reyohoho-version">v${VERSION}</span>
      </span>
      <span class="reyohoho-proxy-status" data-status="${proxyStatus.status}">${getStatusText(proxyStatus.status)}</span>
      <button type="button" class="reyohoho-help-toggle" aria-pressed="false" aria-label="Пояснения к настройкам" title="Показать пояснения к настройкам">?</button>
      <button type="button" class="reyohoho-panel-toggle">
        <span>Развернуть ReYohoho <small class="reyohoho-version">v${VERSION}</small></span>
        <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>
    <div class="reyohoho-playback-note" ${callbacks.playbackNoteDismissed ? 'hidden' : ''}>
      <span>Через прокси плеер запрашивает только плейлисты. Видео загружается напрямую с Twitch. Если трансляция в России тормозит, обратитесь к своему провайдеру или в РКН.</span>
      <button class="reyohoho-note-dismiss" type="button" aria-label="Закрыть и больше не показывать предупреждение" title="Больше не показывать">
        <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="reyohoho-promo">
    <a href="${getSponsorUrl()}" target="_blank" rel="noopener noreferrer" class="reyohoho-sponsor" hidden>
      <span class="reyohoho-sponsor-body">
        <img class="reyohoho-sponsor-icon" src="${getSponsorIcon()}" alt="">
        <span class="reyohoho-sponsor-text">
          <span class="reyohoho-sponsor-name">${SPONSOR_NAME} <span class="reyohoho-sponsor-label">Спонсор</span></span>
          <span class="reyohoho-sponsor-desc">${SPONSOR_DESC}</span>
        </span>
        <svg class="reyohoho-sponsor-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4.5h6v6M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>
    </a>
    <div class="reyohoho-promo-support" hidden>
      <a class="reyohoho-goal" href="${BOOSTY_PAGE}" target="_blank" rel="noopener noreferrer" hidden>
        <span class="reyohoho-goal-head">
          <span class="reyohoho-goal-name"></span>
          <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l8-8M5 4h7v7"/></svg>
        </span>
        <span class="reyohoho-goal-foot">
          <span>Сбор на Boosty</span>
          <span class="reyohoho-goal-sums"></span>
          <strong class="reyohoho-goal-percent"></strong>
        </span>
        <progress max="100" value="0" aria-label="Прогресс сбора"></progress>
      </a>
      <div class="reyohoho-support-card" hidden></div>
    </div>
    </div>
    <div class="reyohoho-group">
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Прокси плейлистов</span>
          <span class="reyohoho-row-desc">Открывает доступ к 1080p и 1440p</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-ext-toggle" aria-label="Прокси плейлистов" ${extensionEnabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row reyohoho-server">
        <button type="button" class="reyohoho-server-toggle" aria-expanded="false" aria-controls="reyohoho-server-picker">
          <span class="reyohoho-row-text">
            <span class="reyohoho-row-title">Сервер плейлистов</span>
            <span class="reyohoho-server-summary">
              <span class="reyohoho-server-name"></span>
              <span class="reyohoho-meta" data-status="idle"></span>
            </span>
          </span>
          <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <span class="reyohoho-server-fallback" role="status"></span>
        <div class="reyohoho-server-picker" id="reyohoho-server-picker" hidden>
          <div class="reyohoho-server-tools">
            <div class="reyohoho-scan-state">
              <strong class="reyohoho-scan-channel"></strong>
              <span class="reyohoho-scan-progress" role="status" aria-live="polite"></span>
            </div>
            <button type="button" class="reyohoho-refresh" title="Заново проверить все серверы без кэша">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6v5h-5M20 11a8 8 0 1 0-1.6 6"/></svg>
              <span>Обновить все</span>
            </button>
            <button type="button" class="reyohoho-server-close" aria-label="Свернуть список серверов" title="Свернуть список серверов (Esc)">
              <span>Свернуть</span>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>
            </button>
          </div>
          <div class="reyohoho-scan-help">Авто выбирает лучшее качество для этого канала, затем скорость ответа.</div>
        <div class="reyohoho-server-list" role="radiogroup" aria-label="Сервер плейлистов">
          <span class="reyohoho-server-group">ReYohoho</span>
          ${serverOptionsHtml(PROXY_PROVIDERS.filter((p) => !p.live))}
          <span class="reyohoho-server-group">Сторонние</span>
          ${serverOptionsHtml(PROXY_PROVIDERS.filter((p) => p.live))}
          <span class="reyohoho-server-note">Сторонним уходит только имя канала, без вашего аккаунта. Записи сторонним не уходят.</span>
        </div>
        </div>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Скрыть Audio Only</span>
          <span class="reyohoho-row-desc">Убрать «только звук» из списка качества</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-audio-only-toggle" aria-label="Скрыть Audio Only" ${hideAudioOnlyEnabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Чат через прокси <span class="reyohoho-proxy-status reyohoho-irc-status" data-status="${irc.badgeStatus}">${irc.badgeText}</span></span>
          <span class="reyohoho-row-desc">Если сервер недоступен, чат идёт напрямую</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-irc-toggle" aria-label="Чат через прокси" ${irc.enabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Стабильный эфир <span class="reyohoho-experiment">Эксперимент</span></span>
          <span class="reyohoho-row-desc" id="reyohoho-stable-live-desc">Не загружать незавершённые сегменты и повторять зависшие загрузки. Может увеличить задержку</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-stable-live-toggle" aria-label="Стабильный эфир" aria-describedby="reyohoho-stable-live-desc" ${stableLive === true ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Блокировка рекламы</span>
          <span class="reyohoho-row-desc">VAFT подменяет рекламу чистым потоком</span>
          
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-vaft-toggle" aria-label="Блокировка рекламы" ${vaftEnabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
    </div>
    <div class="reyohoho-diag">
      <label class="reyohoho-diag-label">Diag ID
        <input class="reyohoho-diag-id" type="text" readonly spellcheck="false" value="Получение…" aria-label="Diag ID для поиска диагностических отчётов">
      </label>
      <button type="button" class="reyohoho-diag-copy" aria-label="Копировать Diag ID" disabled>Копировать</button>
      <span class="reyohoho-row-desc">При обращении в поддержку пришлите этот ID и время проблемы</span>
      <span class="reyohoho-diag-status reyohoho-row-desc" role="status"></span>
    </div>
    <nav class="reyohoho-links" aria-label="Новости и поддержка">
      <span class="reyohoho-support-heading">Поддержать проект</span>
      <a href="https://t.me/reyohoho_twitch_ext" target="_blank" rel="noopener noreferrer" class="reyohoho-tg-link" title="Новости в Telegram">
        <svg class="reyohoho-tg-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>
        <span>Новости</span>
      </a>
      ${supportLinks()}
    </nav>
  `;

    choosePromotion(panel, tubernetAdEnabled);
    setupDiagnosticId(panel, callbacks.getDiagnosticId);
    const help = panel.querySelector('.reyohoho-help-toggle');
    help.addEventListener('click', () => {
        const expanded = panel.classList.toggle('reyohoho-show-help');
        help.setAttribute('aria-pressed', String(expanded));
        help.title = (expanded ? 'Скрыть' : 'Показать') + ' пояснения к настройкам';
    });
    panel.querySelector('.reyohoho-note-dismiss').addEventListener('click', () => {
        panel.querySelector('.reyohoho-playback-note').hidden = true;
        callbacks.onDismissPlaybackNote?.();
        help.focus({ preventScroll: true });
    });
    for (const row of panel.querySelectorAll('.reyohoho-row')) {
        const desc = row.querySelector('.reyohoho-row-desc');
        const input = row.querySelector('input[type="checkbox"]');
        if (!desc || !input) continue;
        desc.id ||= input.id + '-desc';
        input.setAttribute('aria-describedby', desc.id);
        row.title = desc.textContent;
    }
    setPanelCompact(panel, callbacks.panelCompact === true);
    panel.querySelector('.reyohoho-panel-toggle').addEventListener('click', () => {
        const compact = !panel.classList.contains('reyohoho-compact');
        setPanelCompact(panel, compact);
        if (callbacks.onPanelCompactChange) callbacks.onPanelCompactChange(compact);
        if (!compact) {
            if (panel.dataset.promo !== 'pending') choosePromotion(panel, panel.dataset.adEnabled === 'true');
            callbacks.onPanelShown?.();
        }
    });

    // Extension toggle handler
    const extToggle = panel.querySelector('#reyohoho-ext-toggle');
    if (extToggle) {
        extToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onExtensionToggle) onExtensionToggle(e.target.checked);
        });
    }

    // The full check is only requested when the list is expanded.
    const serverRoot = panel.querySelector('.reyohoho-server');
    if (serverRoot) {
        const toggleBtn = serverRoot.querySelector('.reyohoho-server-toggle');
        const picker = serverRoot.querySelector('.reyohoho-server-picker');
        const refresh = picker.querySelector('.reyohoho-refresh');
        const close = picker.querySelector('.reyohoho-server-close');
        const list = picker.querySelector('.reyohoho-server-list');
        refresh.addEventListener('click', event => {
            event.stopPropagation();
            if (refresh.disabled) return;
            callbacks.onProviderCheck?.(true);
            if (refresh.disabled) close.focus({ preventScroll: true });
        });
        const options = () => Array.from(list.querySelectorAll('.reyohoho-server-option'));
        const setOpen = (open) => {
            picker.hidden = !open;
            toggleBtn.setAttribute('aria-expanded', String(open));
            if (open) {
                if (callbacks.onProviderCheck) callbacks.onProviderCheck();
                (list.querySelector('[aria-checked="true"]') || options()[0]).focus();
            } else {
                toggleBtn.focus({ preventScroll: true });
            }
        };
        close.addEventListener('click', () => setOpen(false));
        renderProviderSection(panel, callbacks.getProviderState && callbacks.getProviderState());
        toggleBtn.addEventListener('click', () => setOpen(picker.hidden));
        list.addEventListener('click', (e) => {
            const option = e.target.closest('.reyohoho-server-option');
            if (!option) return;
            if (option.getAttribute('aria-checked') === 'true') {
                setOpen(false);
            } else if (callbacks.onProviderChange) {
                callbacks.onProviderChange(option.dataset.id);
            }
        });
        serverRoot.addEventListener('keydown', (e) => {
            if (picker.hidden || (e.key !== 'Escape' && !list.contains(e.target))) return;
            const all = options();
            const i = all.indexOf(document.activeElement);
            let next = null;
            if (e.key === 'ArrowDown') next = all[(i + 1) % all.length];
            else if (e.key === 'ArrowUp') next = all[(i - 1 + all.length) % all.length];
            else if (e.key === 'Home') next = all[0];
            else if (e.key === 'End') next = all[all.length - 1];
            else if (e.key !== 'Escape') return;
            // Keep the keys from Twitch's menu, which would move its own focus or close.
            e.preventDefault();
            e.stopPropagation();
            if (next) {
                next.focus();
            } else {
                setOpen(false);
            }
        });
    }

    // IRC proxy toggle handler
    const ircToggle = panel.querySelector('#reyohoho-irc-toggle');
    if (ircToggle) {
        ircToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onIrcProxyToggle) onIrcProxyToggle(e.target.checked);
        });
    }

    // Audio Only hide toggle handler
    const audioOnlyToggle = panel.querySelector('#reyohoho-audio-only-toggle');
    if (audioOnlyToggle) {
        audioOnlyToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onHideAudioOnlyToggle) onHideAudioOnlyToggle(e.target.checked);
        });
    }

    panel.querySelector('#reyohoho-stable-live-toggle').addEventListener('change', (e) => {
        e.stopPropagation();
        if (onStableLiveToggle) onStableLiveToggle(e.target.checked);
    });

    // VAFT toggle handler
    const vaftToggle = panel.querySelector('#reyohoho-vaft-toggle');
    const vaftTestBtn = panel.querySelector('#reyohoho-vaft-test');
    
    if (vaftToggle) {
        vaftToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            // Show/hide test button
            if (vaftTestBtn) {
                vaftTestBtn.style.display = e.target.checked ? 'block' : 'none';
            }
            if (onVaftToggle) onVaftToggle(e.target.checked);
        });
    }
    
    

    panel.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    // Userscript fallback: render the sponsor icon via <canvas> to bypass the
    // page CSP (Firefox blocks data: <img>). No-op inside the extensions.
    renderSponsorIconFallback(panel);

    return panel;
}

// Updates all live panels. Each toggle is only touched when the caller
// passed a defined value for it — so a partial update (e.g. only the
// IRC proxy state) won't accidentally flip unrelated toggles to their
// boolean default. This guards against bugs where an `undefined`
// argument would coerce to `false` and visually animate a user-enabled
// toggle (e.g. Audio Only) into the OFF position without actually
// changing any persisted state.
function updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    const irc = ircProxy !== undefined
        ? getIrcProxyDisplay(extensionEnabled, ircProxy)
        : null;

    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => {
        if (typeof tubernetAdEnabled === 'boolean'
            && (panel.dataset.promo === 'pending' || panel.dataset.adEnabled !== String(tubernetAdEnabled))) {
            choosePromotion(panel, tubernetAdEnabled);
        }
        const extToggle = panel.querySelector('#reyohoho-ext-toggle');
        if (extToggle && typeof extensionEnabled === 'boolean') {
            extToggle.checked = extensionEnabled;
        }
        const stableToggle = panel.querySelector('#reyohoho-stable-live-toggle');
        if (stableToggle && typeof stableLive === 'boolean') stableToggle.checked = stableLive;
        const vaftToggle = panel.querySelector('#reyohoho-vaft-toggle');
        if (vaftToggle && typeof vaftEnabled === 'boolean') {
            vaftToggle.checked = vaftEnabled;
        }
        const ircToggle = panel.querySelector('#reyohoho-irc-toggle');
        if (ircToggle && irc) {
            ircToggle.checked = irc.enabled;
        }
        const audioOnlyToggle = panel.querySelector('#reyohoho-audio-only-toggle');
        if (audioOnlyToggle && typeof hideAudioOnly === 'boolean') {
            audioOnlyToggle.checked = hideAudioOnly;
        }
        const ircStatusEl = panel.querySelector('.reyohoho-irc-status');
        if (ircStatusEl && irc) {
            ircStatusEl.textContent = irc.badgeText;
            ircStatusEl.dataset.status = irc.badgeStatus;
        }
        const statusEl = panel.querySelector('.reyohoho-header .reyohoho-proxy-status');
        if (statusEl && proxyStatus) {
            statusEl.textContent = getStatusText(proxyStatus.status);
            statusEl.dataset.status = proxyStatus.status;
        }
    });
}

function updateProxyStatusInPanels(proxyStatus, ircProxy) {
    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => {
        const statusEl = panel.querySelector('.reyohoho-header .reyohoho-proxy-status');
        if (statusEl) {
            statusEl.textContent = getStatusText(proxyStatus.status);
            statusEl.dataset.status = proxyStatus.status;
        }
        if (ircProxy) {
            // Re-derive against the panel's current extension toggle state.
            const extToggle = panel.querySelector('#reyohoho-ext-toggle');
            const extEnabled = extToggle ? extToggle.checked : true;
            const irc = getIrcProxyDisplay(extEnabled, ircProxy);
            const ircStatusEl = panel.querySelector('.reyohoho-irc-status');
            if (ircStatusEl) {
                ircStatusEl.textContent = irc.badgeText;
                ircStatusEl.dataset.status = irc.badgeStatus;
            }
        }
    });
}

function injectIntoElement(container, extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    if (!container || container.querySelector('.reyohoho-proxy-settings')) {
        return false;
    }

    const panel = createSettingsPanel(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive);
    container.insertBefore(panel, container.firstChild);
    if (!callbacks.panelCompact && callbacks.onPanelShown) callbacks.onPanelShown();
    return true;
}

function tryInjectSettings(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    const settingsMenu = document.querySelector('[data-a-target="player-settings-menu"]');
    // Twitch may keep the same settings element while closing the menu.
    const existing = settingsMenu?.querySelector('.reyohoho-proxy-settings');
    if (existing) {
        const hidden = !!settingsMenu.closest('[hidden], [aria-hidden="true"]');
        if (hidden) existing.dataset.wasHidden = 'true';
        else if (existing.dataset.wasHidden) {
            delete existing.dataset.wasHidden;
            choosePromotion(existing, tubernetAdEnabled);
            if (!callbacks.panelCompact) callbacks.onPanelShown?.();
        }
        return false;
    }

    if (settingsMenu && injectIntoElement(settingsMenu, extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive)) {
        console.log('[ReYohoho] Injected into player settings menu');
        return true;
    }

    return false;
}

// `getState` is invoked on every relevant mutation so the freshly
// (re)opened settings menu is rendered against the *current* state
// (extension toggle, IRC proxy on/off + availability, etc.) rather than
// the snapshot captured when this observer was first wired up. Without
// this getter, closing and reopening the player settings menu after
// flipping the IRC proxy toggle would re-inject a panel showing the
// stale pre-toggle UI.
function startObserver(getState) {
    const observer = new MutationObserver((mutations) => {
        let shouldCheck = false;

        for (const mutation of mutations) {
            if (mutation.addedNodes.length > 0) {
                shouldCheck = true;
                break;
            }
        }

        if (shouldCheck) {
            const s = getState();
            tryInjectSettings(
                s.extensionEnabled,
                s.vaftEnabled,
                s.proxyStatus,
                s.callbacks,
                s.ircProxy,
                s.hideAudioOnly,
                s.tubernetAdEnabled,
                s.stableLive
            );
        }
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });

    return observer;
}




// ============================================
// ReYohoho Twitch Proxy - Content Script
// ============================================



function startContentDiagnostics({ api, userscript, version, getContext }) {
    const recorder = createDiagnosticRecorder('content');
    const sessionId = createDiagnosticId();
    let environment = { userAgent: navigator.userAgent, platform: navigator.platform }, video = null, lastReport = 0, flushing = false, errorTimer;
    if (!userscript) recorder.captureConsole();
    const pageStorage = {
        async get(keys) {
            const result = {};
            const names = keys || Object.keys(localStorage).filter(k => k.startsWith('rteDiagnostic'));
            for (const key of names) {
                const value = localStorage.getItem(key);
                if (value != null) { try { result[key] = JSON.parse(value); } catch (_) {} }
            }
            return result;
        },
        async set(data) { for (const [key, value] of Object.entries(data)) localStorage.setItem(key, JSON.stringify(value)); },
        async remove(key) { localStorage.removeItem(key); }
    };
    const delivery = userscript ? createDiagnosticsDelivery(pageStorage, fetch.bind(globalThis), DIAGNOSTICS_ENDPOINTS) : null;
    async function flush(reason = 'periodic') {
        if (flushing) return;
        flushing = true;
        const events = recorder.events.splice(0);
        try {
            const detailed = reason === 'error' || reason === 'settings' || reason === 'recovery';
            const selected = detailed ? events.slice() : events.filter(event => event.at >= lastReport
                && /summary|error|rejection|freeze|startup-stall|recovery|recovered|overlay|opaque|^proxy\.|^video\.start$/.test(event.type)).slice(-32);
            const report = { schema: 1, id: createDiagnosticId(), installationId: sessionId, sessionId,
                createdAt: Date.now(), version, platform: userscript ? 'userscript' : api.runtime.getURL('').startsWith('moz-extension:') ? 'firefox' : 'chromium',
                reason, context: recorder.clean({ ...getContext(), environment, video, droppedEvents: recorder.dropped }), events: selected };
            while (new TextEncoder().encode(JSON.stringify(report)).length > 48000 && report.events.length) report.events.shift();
            const accepted = userscript ? await delivery.enqueue(report)
                : (await api.runtime.sendMessage({ type: 'diagnosticReport', report }))?.accepted;
            if (!accepted) throw new Error('Diagnostic report was not queued');
            recorder.events.unshift(...events.slice(-64));
            recorder.events.splice(0, Math.max(0, recorder.events.length - 128));
            lastReport = report.createdAt;
            if (delivery) delivery.drain().catch(() => {});
        } catch (_) {
            recorder.events.unshift(...events);
            recorder.events.splice(0, Math.max(0, recorder.events.length - 128));
        } finally { flushing = false; }
    }
    window.addEventListener('rte-diagnostic', event => {
        try {
            if (typeof event.detail !== 'string' || event.detail.length > 12000) return;
            const entry = JSON.parse(event.detail);
            if (!entry || typeof entry.type !== 'string' || !['main', 'worker'].includes(entry.source)) return;
            if (entry.type === 'environment') environment = recorder.clean(entry.data);
            if (entry.type === 'bootstrap') environment.pageBootstrap = recorder.clean(entry.data);
            if (entry.type === 'video.sample') video = recorder.clean(entry.data);
            recorder.record(entry.type, { origin: entry.source, detail: entry.data }, Date.now());
            const recoveryEvent = entry.type === 'video.recovered' || /^(?:recovery|proxy)\./.test(entry.type);
            if ((recoveryEvent || /error|rejection|freeze|startup-stall|overlay/.test(entry.type)) && !errorTimer) {
                const delay = Math.max(1000, 15001 - (Date.now() - lastReport));
                errorTimer = setTimeout(() => { errorTimer = null; flush(recoveryEvent ? 'recovery' : 'error'); }, delay);
            }
        } catch (_) {}
    });
    // Let the content script finish initialization before reading its context.
    queueMicrotask(() => {
        window.dispatchEvent(new CustomEvent('rte-diagnostics-ready'));
        flush('startup');
    });
    setInterval(() => flush(), 5 * 60000);
    if (delivery) {
        setInterval(() => delivery.drain().catch(() => {}), 60000);
        window.addEventListener('online', () => delivery.drain().catch(() => {}));
    }
    // Queue an acknowledged report before navigation; don't depend solely on unload delivery.
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush('hidden'); });
    window.addEventListener('pagehide', () => flush('pagehide'));
    return { flush, recorder, async getId() {
        if (delivery) return delivery.getInstallationId();
        const response = await api.runtime.sendMessage({ type: 'getDiagnosticId' });
        return response?.installationId;
    } };
}


(function() {
    'use strict';

    // Detect environment.
    //
    // Firefox userscripts (MAIN world) expose neither `browser` nor `chrome`,
    // so we MUST `typeof`-guard both sides — referencing an undeclared
    // identifier would throw `ReferenceError` in strict mode and abort the
    // entire IIFE, which is what was breaking the userscript UI.
    const isUserscript = typeof window.__REYOHOHO_USERSCRIPT__ !== 'undefined';
    const isExtension = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id;
    const api = (typeof browser !== 'undefined')
        ? browser
        : (typeof chrome !== 'undefined' ? chrome : null);

    // Storage adapter
    const storageAdapter = isUserscript ? window.__REYOHOHO_STORAGE__ : {
        async get(keys) {
            return api.storage.local.get(keys);
        },
        async set(data) {
            return api.storage.local.set(data);
        }
    };

    // State
    let extensionEnabled = true;
    let vaftEnabled = false;
    let vaftInitialized = false;
    let vaftRootObserver = null;
    let ircProxyEnabled = false;
    let ircProxyAvailable = true;
    let hideAudioOnlyEnabled = false;
    let stableLiveEnabled = false;
    let panelCompact = false;
    let playbackNoteDismissed = false;
    let proxyStatus = { status: 'unknown' };
    // Tubernet sponsor block gate. Fail-closed: starts hidden and is only
    // revealed once the backend explicitly returns ad_enabled=true. A timeout,
    // network error or `false` keeps it hidden.
    let tubernetAdEnabled = null;
    // Playlist server picked in the panel (PROXY_PROVIDERS id) and the last
    // staged measurement for each server on this page.
    let proxyProviderId = 'auto';
    const providerChecks = {};
    let diagnostics;
    try { diagnostics = startContentDiagnostics({
        api, userscript: isUserscript, version: VERSION,
        getContext: () => ({ path: location.pathname,
            settings: { extensionEnabled, vaftEnabled, stableLiveEnabled, ircProxyEnabled, ircProxyAvailable, hideAudioOnlyEnabled, proxyProviderId },
            appliedFlags: { extensionEnabled: isExtensionEnabledSync(), vaftEnabled: isVaftEnabledSync(), stableLiveEnabled: isStableLiveEnabledSync() },
            proxyStatus, providerChecks })
    }); } catch (error) {
        console.warn('[ReYohoho] Diagnostics unavailable:', error.name);
        diagnostics = { async flush() {} };
    }

    // Check extension enabled synchronously from localStorage
    function isExtensionEnabledSync() {
        try {
            const stored = localStorage.getItem('reyohoho_enabled');
            return stored !== 'false'; // Default to true
        } catch (e) {
            return true;
        }
    }

    // Check VAFT enabled synchronously from localStorage (fallback for fast injection)
    function isVaftEnabledSync() {
        try {
            const stored = localStorage.getItem('reyohoho_vaft_enabled');
            return stored === 'true';
        } catch (e) {
            return false;
        }
    }

    // IRC chat proxy toggle. Opt-in: only `'true'` enables the rewrite,
    // everything else (missing, `'false'`, unreadable) means disabled.
    function isIrcProxyEnabledSync() {
        try {
            return localStorage.getItem('reyohoho_irc_proxy_enabled') === 'true';
        } catch (e) {
            return false;
        }
    }

    // Last known reachability of the IRC proxy host (defaults to true)
    function isIrcProxyAvailableSync() {
        try {
            return localStorage.getItem('reyohoho_irc_proxy_available') !== 'false';
        } catch (e) {
            return true;
        }
    }

    // Hide audio_only quality from the master playlist. Default is OFF
    // (audio_only stays visible like vanilla Twitch); user opts in via the
    // UI toggle. Only the literal string 'true' counts as enabled.
    function isHideAudioOnlyEnabledSync() {
        try {
            return localStorage.getItem('reyohoho_hide_audio_only') === 'true';
        } catch (e) {
            return false;
        }
    }

    function isStableLiveEnabledSync() {
        try { return localStorage.getItem('reyohoho_stable_live') === 'true'; }
        catch (e) { return false; }
    }

    function saveStableLiveToLocalStorage(enabled) {
        try {
            localStorage.setItem('reyohoho_stable_live', String(enabled));
            return true;
        } catch (e) { return false; }
    }

    // Save extension state to localStorage for sync access
    function saveExtensionToLocalStorage(enabled) {
        try {
            localStorage.setItem('reyohoho_enabled', enabled ? 'true' : 'false');
        } catch (e) {}
    }

    // Save VAFT state to localStorage for sync access
    function saveVaftToLocalStorage(enabled) {
        try {
            localStorage.setItem('reyohoho_vaft_enabled', enabled ? 'true' : 'false');
        } catch (e) {}
    }

    function saveIrcProxyEnabledToLocalStorage(enabled) {
        try {
            localStorage.setItem('reyohoho_irc_proxy_enabled', enabled ? 'true' : 'false');
        } catch (e) {}
    }

    function saveIrcProxyAvailableToLocalStorage(available) {
        try {
            localStorage.setItem('reyohoho_irc_proxy_available', available ? 'true' : 'false');
        } catch (e) {}
    }

    function saveHideAudioOnlyToLocalStorage(enabled) {
        try {
            localStorage.setItem('reyohoho_hide_audio_only', enabled ? 'true' : 'false');
        } catch (e) {}
    }

    // Inject VAFT into page context
    function injectVAFT() {
        if (vaftInitialized || vaftRootObserver) return;

        // A userscript can run before <html> exists. Waiting for DOMContentLoaded
        // would miss the player's first Worker.
        if (isUserscript && !document.documentElement) {
            vaftRootObserver = new MutationObserver(() => {
                if (!document.documentElement) return;
                vaftRootObserver.disconnect();
                vaftRootObserver = null;
                if (vaftEnabled) injectVAFT();
            });
            vaftRootObserver.observe(document, { childList: true });
            return;
        }
        
        try {
            const script = document.createElement('script');
            
            // Chromium: use external file due to CSP restrictions
            // Firefox/Userscript: use inline script
            script.textContent = `// Upstream TwitchAdSolutions VAFT v68.5.7
// Source: https://github.com/ryanbr/TwitchAdSolutions/raw/refs/heads/master/vaft/vaft.user.js
// Do not edit manually — run: node scripts/sync-vaft.js
// (this file = upstream + ReYohoho patches; patches are defined in scripts/sync-vaft.js)
(function() {
    // Skip injection in nested frames that aren't legitimate Twitch embed contexts.
    // Twitch's main channel page has 5+ hidden cross-origin iframes (auth, analytics,
    // ad SDK, etc.) and userscript managers / uBO inject into all matching ones. Each
    // becomes a racing vaft instance that fights for player control. Only the top frame
    // hosts the player on twitch.tv/CHANNEL; nested auxiliary frames are noise.
    // Allow-list for nested-frame injection: Twitch's three documented embed contexts
    // (https://dev.twitch.tv/docs/embed/video-and-clips/) — preserves Twitch streams
    // embedded on third-party sites where vaft runs in an iframe whose parent is on
    // a different origin.
    // Use window.frameElement to detect nested frames — null on top frame, the iframe
    // element on a same-origin nested frame, throws on a cross-origin nested frame.
    // More reliable than 'window !== window.top' because Tampermonkey wraps window in a
    // proxy where the strict comparison can return true even on the top frame.
    let _isNested = false;
    try { _isNested = window.frameElement !== null; } catch (_e) { _isNested = true; }
    if (_isNested) {
        const _host = document.location.hostname;
        const _isEmbedContext = _host === 'player.twitch.tv' || _host === 'embed.twitch.tv' || document.location.pathname.startsWith('/embed/');
        if (!_isEmbedContext) {
            console.log('[AD DEBUG] vaft skipped — nested frame on ' + _host + document.location.pathname + ' (not a Twitch embed). If you see this on twitch.tv/CHANNEL top frame, please report.');
            return;
        }
    }
    // Skip injection on the Twitch clip editor — clips.twitch.tv host or /<channel>/clip/<slug> path.
    // Our fetch/Worker hooks and buffer monitor are aimed at the live channel player; on the
    // clip editor's seekable preview they have no ads to act on and have caused the preview
    // to freeze when the user drags the trim range. (Sync'd with TTV-AB v6.4.9.)
    {
        const _clipHost = document.location.hostname;
        const _clipPath = document.location.pathname || '';
        if (_clipHost === 'clips.twitch.tv' || /^\\/[^/]+\\/clip\\/[^/]+/.test(_clipPath)) {
            console.log('[AD DEBUG] vaft skipped — clip editor page (' + _clipHost + _clipPath + ').');
            return;
        }
    }
    'use strict';
    const ourTwitchAdSolutionsVersion = 93;// Used to prevent conflicts with outdated versions of the scripts
    console.log('[AD DEBUG] TwitchAdSolutions vaft v' + ourTwitchAdSolutionsVersion + ' loading');
    if (typeof window.twitchAdSolutionsVersion !== 'undefined' && window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion) {
        console.log('[AD DEBUG] CONFLICT: vaft v' + ourTwitchAdSolutionsVersion + ' skipped — another script already active (v' + window.twitchAdSolutionsVersion + '). Remove duplicate scripts.');
        return;
    }
    window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;
    // Configuration and state shared between window and worker scopes
    function declareOptions(scope) {
        // 'twitch-stitched' catches the twitch-stitched-* DATERANGE class family
        // (-ad, -mid, -pod, etc.) without requiring an exact -ad suffix. Twitch-
        // prefixed so we don't re-introduce the PR #120 false-positive from bare
        // 'stitched' substring match. The specific twitch-stitched-ad DATERANGE
        // marker is a subset of this prefix.
        scope.AdSignifiers = ['stitched-ad', 'EXT-X-CUE-OUT', 'twitch-stitched', 'EXT-X-DATERANGE:CLASS="twitch-maf-ad"', 'EXT-X-DATERANGE:CLASS="twitch-trigger"'];
        // DATERANGE classes confirmed as session/source metadata over weeks of field
        // observation — surface as "candidates" otherwise. Filtered out by the candidate
        // logger so the diagnostic stays focused on genuinely new markers.
        scope.KnownNonAdSignifiers = ['twitch-session', 'twitch-stream-source', 'twitch-ad-quartile', 'twitch-assignment'];
        scope.AdSegmentURLPatterns = ['/adsquared/', '/_404/', '/processing'];
        // Precompiled regexes shared across the stripAdSegments hot path. Declared
        // here (serialized into the worker blob with declareOptions) so literals
        // inside the per-line strip loop don't recompile on every iteration — for
        // a 100-line m3u8 at ~2 polls/sec during an ad break, hoisting the URL
        // rewrite alone saves ~200 regex compilations per second.
        scope.TwitchAdUrlRewriteRegex = /(X-TV-TWITCH-AD(?:-[A-Z]+)*-URLS?=")[^"]*(")/g;
        scope.UriAttributeRegex = /URI="([^"]+)"/;
        scope.ClientID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        scope.BackupPlayerTypes = [
            // Order matters: first clean type wins. 'embed' moved to end — field-observed
            // Twitch returns GQL 'server error' for streamPlaybackAccessToken on embed when
            // requested from twitch.tv origin, wasting ~200-400ms per break as first-try.
            // Kept in case it ever succeeds on some channel/user combo.
            'site',//Source
            'popout',//Source
            'mobile_web',//Mobile
            'embed',//Source (unreliable — see note above)
            'picture-by-picture',//ReYohoho: ad-free mini-player (360p) — only used during ad breaks, auto-recovers to full quality
            // 'autoplay' (360p) removed: when committed as cycle backup, the player gets stuck
            // in an endless loading circle after the CSAI-only path releases the backup —
            // autoplay variants don't transition cleanly back to main stream variants.
        ];
        scope.FallbackPlayerType = 'site';// was 'embed' — site is more reliable when all Source types end up ad-laden
        scope.ForceAccessTokenPlayerType = 'popout';
        scope.PreferLowQualityBackup = true;// Hybrid safety net for SSAI-heavy breaks: sticky escape hatch (fires after ~8s stuck in all-stripped state) + autoplay (360p) as last-resort backup when all Source types are ad-laden. Default on; set twitchAdSolutions_preferLowQualityBackup=false to disable.
        scope.FastAutoplayFirstTry = true;// When the prior break committed autoplay-via-escape-hatch, prepend autoplay (360p) to position 0 of playerTypesToTry on the next break — autoplay wins on first probe (~340ms) instead of cycling through 4 Source types (~1.5-2s). Auto-resets when a Source-tier type wins (channel recovered), so quality returns to full automatically if Twitch ever brings back non-ad-laden Source backups. Default on as of v67.1.0 — field data (project_all_channels_csai_only_marked) confirms every observed channel exhausts Source-tier on every break. Opt-out via localStorage twitchAdSolutions_fastAutoplayFirstTry=false.
        scope.BackupSwapFirst = true;// On ad detect, immediately swap to a backup player-type m3u8 (TTV-AB-style). Avoids MediaSource mixing from strip activity — fewer loading circles in field. Cost: extra fetches on every ad break. Default on; set twitchAdSolutions_backupSwapFirst=false to disable.
        scope.DisableAdSpoofing = true;// Default OFF (was ON through v68.2.0). The always-100%-watched + audible + visible spoof beacon pattern may itself fingerprint as anomalous and trigger detection escalation (CSAI reaching the committed backup) — observed correlation in field + TTV-AB maintainer hypothesis. Spoof-accepted (no GQL rejection) does NOT prove not-fingerprinted; Twitch can 200-OK while using the beacon pattern as silent detection input. Opt in by setting twitchAdSolutions_disableAdSpoofing=false to re-enable the GQL ad-tracking beacons (video_ad_impression, video_ad_quartile_complete x 4, video_ad_pod_complete).
        scope.RecoverFromSilentMute = true;// On hard reload, if the element is already muted but vaft has successfully unmuted at any point earlier this session, treat it as a silent Twitch re-mute and recover via the backstop. Default on; set twitchAdSolutions_recoverFromSilentMute=false to disable (useful for users who deliberately mute mid-session).
        scope.SoftReloadNoStrip = true;// Issue #129 (mode D): post-ad reload uses SOFT reload when the break stripped no segments (BackupSwapFirst CSAI swap). Hard reload's MediaSource flush is only needed after strip injection (BLANK_MP4/recovery) — on a no-strip break it just pays the desktop black-screen + play-icon teardown for nothing. Default on; set twitchAdSolutions_softReloadNoStrip=false to force the old always-hard behavior.
        scope.DisablePostBreakWedge = false;// Post-break video-wedge recovery (mirrors GosuDRM/TTV-AB _checkPostBreakWedge, v12.0.0). Detects "audio running, video frozen" after an ad break — playhead advancing while the decoder emits no new frames — via getVideoPlaybackQuality().totalVideoFrames, which the currentTime-based freeze checks can't see. Default on. Set twitchAdSolutions_disablePostBreakWedge=true to turn it OFF.
        scope.SkipPlayerReloadOnHevc = false;// If true this will skip player reload on streams which have 2k/4k quality (if you enable this and you use the 2k/4k quality setting you'll get error #4000 / #3000 / spinning wheel on chrome based browsers). Despite the name, gates BOTH enhanced families (HEVC and AV1) since v68.5.3.
        scope.AlwaysReloadPlayerOnAd = false;// Always pause/play when entering/leaving ads
        scope.ReloadPlayerAfterAd = true;// After the ad finishes do a player reload instead of pause/play
        scope.ReloadCooldownSeconds = 30;// Minimum seconds between reloads — breaks CSAI cascades triggered by reload
        scope.DisableReloadCap = false;// If true, buffer monitor reloads unlimited times (pre-v47 behavior, risk of cascade)
        scope.DriftCorrectionRate = 1.1;// Playback rate for catching up to live edge after reload (0 = disable drift correction)
        scope.EarlyReloadPollThreshold = 3;// Number of consecutive all-stripped polls before triggering early reload (each poll ~2s, so 3 = ~6s, 5 = ~10s, 10 = ~20s; 0 = disable). Lowered from 5 to 3 to match the testing variant — field reports indicate faster early-reload recovers heavier SSAI breaks more cleanly. Override via localStorage twitchAdSolutions_earlyReloadPollThreshold.
        scope.PinBackupPlayerType = true;// Remember which backup player type worked and try it first on next ad break
        scope.PlayerReloadMinimalRequestsTime = 1500;
        scope.PlayerReloadMinimalRequestsPlayerIndex = 2;//autoplay
        scope.HasTriggeredPlayerReload = false;
        scope.StreamInfos = Object.create(null);
        scope.StreamInfosByUrl = Object.create(null);
        scope.GQLDeviceID = null;
        scope.ClientVersion = null;
        scope.ClientSession = null;
        scope.ClientIntegrityHeader = null;
        scope.AuthorizationHeader = undefined;
        scope.SimulatedAdsDepth = 0;
        scope.PlayerBufferingFix = true;// If true this will pause/play the player when it gets stuck buffering
        scope.PlayerBufferingDelay = 600;// How often should we check the player state (in milliseconds)
        scope.PlayerBufferingSameStateCount = 3;// How many times of seeing the same player state until we trigger pause/play (it will only trigger it one time until the player state changes again)
        scope.PlayerBufferingDangerZone = 0.5;// Lowered 1 → 0.5: at the live edge with thin-but-functional buffer (~0.7-0.95s), the AND check (positionFrozen + bufferDuration < DangerZone) was firing on real momentary stalls — but the pause/play "fix" interacts badly with Twitch's playback-monitor (snaps to "buffered region 0.04xxx"), creating a self-sustaining cascade where each fix degrades currentTime. Lower threshold confines firing to truly-drained buffer states (<0.5s) where intervention is unambiguously needed.
        scope.PlayerBufferingDoPlayerReload = false;// If true this will do a player reload instead of pause/play (player reloading is better at fixing the playback issues but it takes slightly longer)
        scope.PlayerBufferingMinRepeatDelay = 8000;// Minimum delay (in milliseconds) between each pause/play (this is to avoid over pressing pause/play when there are genuine buffering problems)
        scope.PlayerBufferingPrerollCheckEnabled = false;// Enable this if you're getting an immediate pause/play/reload as you open a stream (which is causing the stream to take longer to load). One problem with this being true is that it can cause the player to get stuck in some instances requiring the user to press pause/play
        scope.PlayerBufferingPrerollCheckOffset = 5;// How far the stream need to move before doing the buffering mitigation (depends on PlayerBufferingPrerollCheckEnabled being true)
        scope.V2API = false;
        scope.IsAdStrippingEnabled = true;
        scope.AdSegmentCache = new Map();
        scope.AllSegmentsAreAdSegments = false;
        scope.StreamInfoMaxAgeMs = 30 * 60 * 1000;
    }
    function pruneStreamInfos() {
        const now = Date.now();
        for (const channelName in StreamInfos) {
            const streamInfo = StreamInfos[channelName];
            if (!streamInfo || !streamInfo.LastSeenAt || (now - streamInfo.LastSeenAt) > StreamInfoMaxAgeMs) {
                if (streamInfo && streamInfo.Urls) {
                    for (const url in streamInfo.Urls) {
                        delete StreamInfosByUrl[url];
                    }
                }
                delete StreamInfos[channelName];
            }
        }
    }
    // Creates a new StreamInfo with the full field shape declared up-front.
    // When adding a new streamInfo field, declare it here with an appropriate
    // zero value so the complete shape is visible in one place.
    function createStreamInfo(channelName, encodingsM3u8, usherParams) {
        return {
            // Identity / lifecycle
            ChannelName: channelName,
            LastSeenAt: Date.now(),
            EncodingsM3U8: encodingsM3u8,
            UsherParams: usherParams,
            // Resolutions / URL map
            Urls: Object.create(null),// xxx.m3u8 -> { Resolution: "284x160", FrameRate: 30.0 }
            ResolutionList: [],
            RequestedAds: new Set(),
            SpoofedAdIds: new Set(),// notifyAdComplete: stitched-ad IDs already spoofed this break (multi-poll dedup). Cleared at break end.
            // Modified m3u8 state
            ModifiedM3U8: null,
            IsUsingModifiedM3U8: false,
            // Ad-break state
            IsShowingAd: false,
            IsMidroll: false,
            AdBreakStartedAt: 0,
            PodLength: 1,
            HasConfirmedAdAttrs: false,
            CleanPlaylistCount: 0,
            PendingAdEndAt: 0,// Timestamp of first clean poll seen this break — drives the bounce-tolerant max-wait escalation gate (TTV-AB v6.6.7 #1/#4)
            AdEndBounceCount: 0,// Count of ad-marker bounces while PendingAdEndAt is alive — telemetry only
            ConsecutiveZeroStripBreaks: 0,
            CsaiOnlyThisBreak: false,
            // Strip state
            IsStrippingAdSegments: false,
            NumStrippedAdSegments: 0,
            RecoverySegments: [],
            RecoveryStartSeq: undefined,// LOAD-BEARING: explicitly checked with \`!== undefined\`
            FreezeStartedAt: 0,
            ConsecutiveAllStrippedPolls: 0,
            TotalAllStrippedPolls: 0,
            // Clean playlist snapshot for all-stripped recovery (mirrors TTV-AB)
            LastCleanNativeM3U8: null,
            LastCleanNativePlaylistAt: 0,
            // Backup player type cycling
            BackupEncodingsM3U8Cache: [],
            ActiveBackupPlayerType: null,
            PinnedBackupPlayerType: null,
            LastCommittedBackupPlayerType: null,
            FailedBackupPlayerTypes: new Map(),// Map<playerType, timestamp> — failures expire after 15s for retry
            LoggedBackupAdsByType: null,// lazy-init to Set on first "backup has ads" log
            CycleRescuedThisBreak: false,
            // Early reload
            EarlyReloadCount: 0,
            EarlyReloadAtPoll: 0,
            EarlyReloadTriggered: false,
            EarlyReloadAwaitingResult: false,
            // Hybrid-mode state (PreferLowQualityBackup)
            EscapeHatchFired: false,
            LastBreakUsedEscapeHatch: false,// FastAutoplayFirstTry: set when a break commits autoplay via PreferLowQualityBackup escape hatch (= all 4 Source types contaminated this break). Read at next break's backup-search entry to prepend autoplay first. Reset when a Source-tier type wins (channel recovered).
            FastAutoplayConsecutive: 0,// Count of consecutive breaks won by fast-autoplay without testing Source-tier. Triggers periodic re-probe to detect channel recovery (Twitch reversing CSAI delivery). Reset when full Source-tier probe runs or Source-tier wins.
            // Reload cooldown
            LastPlayerReload: 0,
            ReloadTimestamps: [],
            // Diagnostic flags (once-per-session)
            HasCheckedUnknownTags: false,
            HasLoggedAdAttributes: false,
            HasLoggedUnknownSignifiers: false,
            LoggedOfflineTransition: false,// Detection diagnostic: set when m3u8 transitions to offline-shape mid-session.
            ConsecutiveTokenFetchFailures: 0,// Detection diagnostic: counter for consecutive failed access-token fetches across player types. Logged at threshold, reset on success.
            LoggedTokenFailureStreak: false,// Once-per-streak guard for the threshold log.
        };
    }
    function maskAsNative(fn, name) {
        fn.toString = () => 'function ' + name + '() { [native code] }';
        return fn;
    }
    // CSAI ad-request counters, keyed by type and split on whether a detected ad break was in
    // progress. The no-break tally is the point: an ad served while the m3u8 carried no markers
    // is one vaft never sees — nothing stripped, no backup searched, nothing else in the log.
    // The previous once-per-session latch could not surface that at all.
    const csaiRequestCounts = Object.create(null);
    function countCsaiRequest(csaiType, transport) {
        const inBreak = playerBufferState.inAdBreak === true;
        const c = csaiRequestCounts[csaiType] || (csaiRequestCounts[csaiType] = { inBreak: 0, noBreak: 0 });
        const n = inBreak ? ++c.inBreak : ++c.noBreak;
        // First, then every 10th. Both totals and the channel ride on every line so a dump
        // spanning several channels reads as a ratio without the whole session in hand.
        if (n !== 1 && n % 10 !== 0) { return; }
        const chan = playerBufferState.channelName ? ' on ' + playerBufferState.channelName : '';
        console.log('[AD DEBUG] CSAI ad request (' + transport + ') — type: ' + csaiType + chan
            + (inBreak ? ' during a detected break' : ' with NO break detected — vaft never saw this ad')
            + ' | this type so far: ' + c.noBreak + ' unseen, ' + c.inBreak + ' during breaks'
            + (n === 1 ? ' (client-side insertion, not blockable via m3u8)' : ''));
    }
    let isActivelyStrippingAds = false;
    let localStorageHookFailed = false;
    const twitchWorkers = [];
    let cachedRootNode = null;// Cached #root DOM element (never changes in React SPAs)
    let cachedPlayerRootDiv = null;// Cached .video-player element
    // One-shot flags for overlay-hide logs. Twitch's React tree re-mounts SDA
    // wrappers and ad-break cards constantly during an ad break, so the
    // hide-and-log fires hundreds of times. Log the first occurrence of each
    // hide type per page load, then stay silent — the hide itself still runs
    // on every tick via dataset-based dedup.
    let loggedSdaHide = false;
    // Strings used to detect and handle conflicting Twitch worker overrides (e.g. TwitchNoSub)
    const workerStringConflicts = [
        'twitch',
        'isVariantA'// TwitchNoSub
    ];
    const workerStringReinsert = [
        'isVariantA',// TwitchNoSub (prior to (0.9))
        'besuper/',// TwitchNoSub (0.9)
        '\${patch_url}'// TwitchNoSub (0.9.1)
    ];
    // Walk the Worker prototype chain and remove conflicting overrides
    function getCleanWorker(worker) {
        let root = null;
        let parent = null;
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringConflicts.some((x) => workerString.includes(x))) {
                if (parent !== null) {
                    // Another extension may have frozen Worker.prototype or set non-configurable
                    // [[Prototype]]; setPrototypeOf throws TypeError in that case. Catch per-link
                    // so a single foreign-frozen ring doesn't abort the whole chain walk.
                    try { Object.setPrototypeOf(parent, Object.getPrototypeOf(proto)); } catch {}
                }
            } else {
                if (root === null) {
                    root = proto;
                }
                parent = proto;
            }
            proto = Object.getPrototypeOf(proto);
        }
        return root;
    }
    function getWorkersForReinsert(worker) {
        const result = [];
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringReinsert.some((x) => workerString.includes(x))) {
                result.push(proto);
            }
            proto = Object.getPrototypeOf(proto);
        }
        return result;
    }
    function reinsertWorkers(worker, reinsert) {
        let parent = worker;
        for (let i = 0; i < reinsert.length; i++) {
            // Per-link try-catch: a foreign extension that froze a single proto entry
            // shouldn't break the whole reinsertion chain. Skip the failing link, keep going.
            try { Object.setPrototypeOf(reinsert[i], parent); } catch {}
            parent = reinsert[i];
        }
        return parent;
    }
    function isValidWorker(worker) {
        const workerString = worker.toString();
        const hasConflict = workerStringConflicts.some((x) => workerString.includes(x));
        const hasReinsert = workerStringReinsert.some((x) => workerString.includes(x));
        if (hasConflict && !hasReinsert) {
            console.log('[AD DEBUG] Worker rejected — conflict string found: ' + workerStringConflicts.filter((x) => workerString.includes(x)).join(', '));
        }
        return !hasConflict || hasReinsert;
    }
    // Replace window.Worker to intercept Twitch's video worker and inject ad-blocking logic
    let injectedBlobUrl = null;
    let originalRevokeObjectURL = null;
    function hookWindowWorker() {
        // Prevent Twitch from revoking our injected worker blob URL
        if (!URL.revokeObjectURL.__tasMasked) {
            originalRevokeObjectURL = URL.revokeObjectURL;
            URL.revokeObjectURL = maskAsNative(function(url) {
                if (url === injectedBlobUrl) return;
                return originalRevokeObjectURL.call(this, url);
            }, 'revokeObjectURL');
            URL.revokeObjectURL.__tasMasked = true;
        }
        const reinsert = getWorkersForReinsert(window.Worker);
        const cleanWorker = getCleanWorker(window.Worker) || window.Worker;
        const newWorker = class Worker extends cleanWorker {
            constructor(twitchBlobUrl, options) {
                let isTwitchWorker = false;
                try {
                    const parsed = new URL(twitchBlobUrl);
                    isTwitchWorker = parsed.protocol === 'blob:' && /^https:\\/\\/(?:[^/]+\\.)?twitch\\.tv$/.test(parsed.origin) && options?.type !== 'module';
                } catch {}
                if (!isTwitchWorker) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Non-Twitch worker skipped: ' + twitchBlobUrl);
                    return;
                }
                // Pre-check: verify we can fetch the worker JS before injecting
                let prefetchedWorkerJs = null;
                try { prefetchedWorkerJs = getWasmWorkerJs(twitchBlobUrl); } catch {}
                if (!prefetchedWorkerJs) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Failed to fetch worker JS — falling back to unmodified worker');
                    return;
                }
                // Blob already carries our hooks: re-injecting would install
                // hookWorkerFetch twice and double-process every m3u8 response.
                // Reuse it as-is, but still register below so its messages are heard.
                const alreadyHooked = prefetchedWorkerJs.includes('/* reyohoho-vaft-worker-v1 */') || prefetchedWorkerJs.includes('hookWorkerFetch');
                const newBlobStr = \`
                    \${window.__rteDiagnosticWorkerSource || ''}
                    /* reyohoho-vaft-worker-v1 */
                    ;(() => {
                    if (self.__rteVaftWorkerHook) return;
                    const previousFetch = self.fetch;
                    try {
                    const pendingFetchRequests = new Map();
                    \${hasAdTags.toString()}
                    \${getMatchedAdSignifiers.toString()}
                    \${notifyAdComplete.toString()}
                    \${stripAdSegments.toString()}
                    \${videoCodecFamily.toString()}
                    \${getStreamUrlForResolution.toString()}
                    \${processM3U8.toString()}
                    \${createMediaSequencer.toString()}
                    \${sequenceM3U8.toString()}
                    \${hookWorkerFetch.toString()}
                    \${declareOptions.toString()}
                    \${getAccessToken.toString()}
                    \${gqlRequest.toString()}
                    \${parseAttributes.toString()}
                    \${getServerTimeFromM3u8.toString()}
                    \${replaceServerTimeInM3u8.toString()}
                    \${pruneStreamInfos.toString()}
                    \${createStreamInfo.toString()}
                    declareOptions(self);
                    if (!self.__tasPruneInterval) {
                        self.__tasPruneInterval = setInterval(pruneStreamInfos, 5 * 60 * 1000);
                    }
                    ReloadPlayerAfterAd = \${ReloadPlayerAfterAd};
                    ReloadCooldownSeconds = \${ReloadCooldownSeconds};
                    DisableReloadCap = \${DisableReloadCap};
                    EarlyReloadPollThreshold = \${EarlyReloadPollThreshold};
                    PinBackupPlayerType = \${PinBackupPlayerType};
                    PreferLowQualityBackup = \${PreferLowQualityBackup};
                    FastAutoplayFirstTry = \${FastAutoplayFirstTry};
                    BackupSwapFirst = \${BackupSwapFirst};
                    DisableAdSpoofing = \${DisableAdSpoofing};
                    SoftReloadNoStrip = \${SoftReloadNoStrip};
                    self.ReyohohoSequencerEnabled = \${(function () { try { return localStorage.getItem('reyohoho_media_sequencer') !== 'false'; } catch (e) { return true; } })()};
                    self.ReyohohoSkipBreakReload = \${(function () { try { return localStorage.getItem('reyohoho_skip_break_reload') === 'true'; } catch (e) { return false; } })()};
                    ForceAccessTokenPlayerType = '\${ForceAccessTokenPlayerType}';
                    GQLDeviceID = \${GQLDeviceID ? "'" + GQLDeviceID + "'" : null};
                    AuthorizationHeader = \${AuthorizationHeader ? "'" + AuthorizationHeader + "'" : undefined};
                    ClientIntegrityHeader = \${ClientIntegrityHeader ? "'" + ClientIntegrityHeader + "'" : null};
                    ClientVersion = \${ClientVersion ? "'" + ClientVersion + "'" : null};
                    ClientSession = \${ClientSession ? "'" + ClientSession + "'" : null};
                    self.addEventListener('message', function(e) {
                        if (e.data.key == 'UpdateClientVersion') {
                            ClientVersion = e.data.value;
                        } else if (e.data.key == 'UpdateClientSession') {
                            ClientSession = e.data.value;
                        } else if (e.data.key == 'UpdateClientId') {
                            ClientID = e.data.value;
                        } else if (e.data.key == 'UpdateDeviceId') {
                            GQLDeviceID = e.data.value;
                        } else if (e.data.key == 'UpdateClientIntegrityHeader') {
                            ClientIntegrityHeader = e.data.value;
                        } else if (e.data.key == 'UpdateAuthorizationHeader') {
                            AuthorizationHeader = e.data.value;
                        } else if (e.data.key == 'FetchResponse') {
                            const responseData = e.data.value;
                            if (pendingFetchRequests.has(responseData.id)) {
                                const { resolve, reject, timeoutId } = pendingFetchRequests.get(responseData.id);
                                clearTimeout(timeoutId);
                                pendingFetchRequests.delete(responseData.id);
                                if (responseData.error) {
                                    reject(new Error(responseData.error));
                                } else {
                                    // Create a Response object from the response data.
                                    // Response constructor only takes status/statusText/headers — url/redirected/type
                                    // must be defined on the instance. IVS WASM validates these (Spade/tracking
                                    // requests) and throws NetworkError if they're missing — TTV-AB v6.3.5 fix.
                                    const response = new Response(responseData.body, {
                                        status: responseData.status,
                                        statusText: responseData.statusText,
                                        headers: responseData.headers
                                    });
                                    try {
                                        Object.defineProperty(response, 'url', { value: responseData.url || '', configurable: true });
                                        Object.defineProperty(response, 'redirected', { value: !!responseData.redirected, configurable: true });
                                        Object.defineProperty(response, 'type', { value: responseData.type || 'basic', configurable: true });
                                    } catch {}
                                    resolve(response);
                                }
                            }
                        } else if (e.data.key == 'TriggeredPlayerReload') {
                            HasTriggeredPlayerReload = true;
                        } else if (e.data.key == 'ReloadSkipped') {
                            // Main thread refused the reload (player healthy) — clear the
                            // early-reload flags so we can re-fire if the player later stalls.
                            // Without this clear, the worker's EarlyReloadTriggered /
                            // EarlyReloadAwaitingResult flags stay set after a healthy-skip,
                            // blocking subsequent early-reload firings in the same break even
                            // if a later poll legitimately calls for one.
                            let cleared = false;
                            for (const channel in StreamInfos) {
                                const si = StreamInfos[channel];
                                if (si && si.EarlyReloadTriggered) {
                                    si.EarlyReloadTriggered = false;
                                    si.EarlyReloadAwaitingResult = false;
                                    si.EarlyReloadCount = Math.max(0, (si.EarlyReloadCount || 0) - 1);
                                    cleared = true;
                                }
                            }
                            if (cleared) {
                                console.log('[AD DEBUG] Reload skipped by main thread (player healthy) — early reload state cleared, can retry');
                            }
                        } else if (e.data.key == 'SimulateAds') {
                            SimulatedAdsDepth = e.data.value;
                            console.log('SimulatedAdsDepth: ' + SimulatedAdsDepth);
                        } else if (e.data.key == 'AllSegmentsAreAdSegments') {
                            AllSegmentsAreAdSegments = !AllSegmentsAreAdSegments;
                            console.log('AllSegmentsAreAdSegments: ' + AllSegmentsAreAdSegments);
                        }
                    });
                    hookWorkerFetch();
                    self.__rteVaftWorkerHook = true;
                    } catch (error) {
                        self.fetch = previousFetch;
                        console.warn('[ReYohoho] VAFT worker bootstrap failed, using original fetch:', error);
                    }
                    })();
                    // Keep the original script outside our lexical scope, including its directive prologue.
                    (0, eval)(\${JSON.stringify(prefetchedWorkerJs)});
                \`;
                if (alreadyHooked) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Worker already hooked — reusing without re-injection');
                } else {
                    console.log('[AD DEBUG] Worker intercepted — injecting ad-block hooks');
                    // Revoke previous blob URL to prevent memory accumulation across worker replacements
                    if (injectedBlobUrl && originalRevokeObjectURL) {
                        try { originalRevokeObjectURL.call(URL, injectedBlobUrl); } catch {}
                    }
                    injectedBlobUrl = URL.createObjectURL(new Blob([newBlobStr]));
                    super(injectedBlobUrl, options);
                }
                try {
                    this.__rteWorkerHooks = { ...this.__rteWorkerHooks, vaft: alreadyHooked ? 'preexisting' : 'injected' };
                    window.__rteDiagnostics?.record('worker.hook', { workerId: this.__rteWorkerId, mode: 'vaft', action: this.__rteWorkerHooks.vaft });
                } catch (_) {}
                twitchWorkers.length = 0;
                twitchWorkers.push(this);
                this.addEventListener('message', (e) => {
                    if (e.data.key == 'UpdateAdBlockBanner') {
                        updateAdblockBanner(e.data);
                        // Track backup stream switches (start and end of ad break)
                        if (e.data.hasAds !== !!playerBufferState.inAdBreak) {
                            playerBufferState.lastBackupSwitchAt = Date.now();
                            // Reset position tracking on ad-end so the stream switch gap isn't detected as a jump
                            if (!e.data.hasAds) {
                                playerBufferState.position = 0;
                            }
                        }
                        playerBufferState.inAdBreak = !!e.data.hasAds;
                        // Clear drift catch-up when ads start — don't run 1.1x during ad handling
                        if (e.data.hasAds && (driftCatchUpInterval || driftCatchUpTimeout)) {
                            if (driftCatchUpInterval) { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
                            if (driftCatchUpTimeout) { clearTimeout(driftCatchUpTimeout); driftCatchUpTimeout = null; }
                            try { getPlayerVideoElement().playbackRate = 1.0; } catch {}
                        }
                    } else if (e.data.key == 'PauseResumePlayer') {
                        doTwitchPlayerTask(true, false);
                    } else if (e.data.key == 'ReloadPlayer') {
                        doTwitchPlayerTask(false, true, e.data.kind);
                    }
                });
                this.addEventListener('message', async event => {
                    if (event.data.key == 'FetchRequest') {
                        const fetchRequest = event.data.value;
                        const responseData = await handleWorkerFetchRequest(fetchRequest);
                        this.postMessage({
                            key: 'FetchResponse',
                            value: responseData
                        });
                    }
                });
                // Worker crash recovery — IVS WASM worker can fire RuntimeError
                // (e.g. "index out of bounds") and die. A single crash fires multiple
                // error events; dedupe via a local flag. On first error, trigger a
                // hard reload via the main reload path — Twitch re-spawns the worker
                // as part of the new player instance, and existing reload cooldown
                // prevents runaway restart loops.
                let crashed = false;
                this.addEventListener('error', (e) => {
                    if (crashed) return;
                    crashed = true;
                    const recovery = window.__reyohohoPlayerRecovery;
                    if (recovery ? !recovery.canReload('worker')
                        : playerBufferState.lastReloadAt && Date.now() - playerBufferState.lastReloadAt < 15000) return;
                    console.log('[AD DEBUG] IVS WASM worker crashed: ' + ((e && e.message) || 'unknown error') + ' — triggering hard reload to recover');
                    try { doTwitchPlayerTask(false, true, 'early'); } catch (err) {
                        console.log('[AD DEBUG] Worker crash recovery failed: ' + err.message);
                    }
                });
            }
        };
        let workerInstance = reinsertWorkers(newWorker, reinsert);
        Object.defineProperty(window, 'Worker', {
            get: function() {
                return workerInstance;
            },
            set: function(value) {
                if (isValidWorker(value)) {
                    workerInstance = value;
                } else {
                    console.log('Attempt to set twitch worker denied');
                }
            }
        });
    }
    function getWasmWorkerJs(twitchBlobUrl) {
        if (!getWasmWorkerJs.cache) {
            getWasmWorkerJs.cache = Object.create(null);
        }
        if (getWasmWorkerJs.cache[twitchBlobUrl]) {
            return getWasmWorkerJs.cache[twitchBlobUrl];
        }
        const req = new XMLHttpRequest();
        req.open('GET', twitchBlobUrl, false);
        req.overrideMimeType("text/javascript");
        req.send();
        const text = req.responseText;
        getWasmWorkerJs.cache[twitchBlobUrl] = text;
        return text;
    }
// ============================================
// ReYohoho Twitch Proxy - Media playlist sequencer (VAFT)
// ============================================
// Port of ReTwitch's MediaSequencer (ads/MediaSequencer.java), minus the ad
// stripping, which VAFT does itself. VAFT serves one variant from several
// sources (the stream, clean backups, replayed snapshots); the player needs
// one numbering across them:
//  - numbers only grow, stay fixed per segment and are shared by all variants
//    of a master (the player carries its position over a quality switch);
//  - #EXT-X-DISCONTINUITY wherever the timeline jumps (source switch, gap);
//  - on a jump, no segment whose PROGRAM-DATE-TIME was already served (a new
//    source's whole window replayed ~30 s per switch);
//  - on a jump, numbers past the served prefetch hints (low latency plays them
//    as the next numbers, so a reused number hid the discontinuity: frozen
//    video on the timestamp jump while audio went on).
// Segments are keyed by source (the playlist's session id: every quality of
// a session shares it and its numbers) plus number and, outside ad breaks, by
// the broadcast's own #EXT-X-TWITCH-LIVE-SEQUENCE (the same in every viewer
// session), so another session lines up with what was served, without a gap.
// A single clean source keeps its numbering untouched.
// Self-contained on purpose: VAFT copies it into the player worker via toString().
// \`log\` (optional) gets a line per jump, switch and time-check escape.
function createMediaSequencer(log) {
    const say = typeof log === 'function' ? log : function () {};
    const MAPPED_SEGMENTS = 768;
    // Polls in a row whose new segments were all held back by the time check:
    // then the check goes, a source with a lagging clock must not stall playback.
    const MAX_HELD_POLLS = 3;
    // On that escape only this many newest segments go out (a live edge, not the window).
    const LIVE_EDGE_SEGMENTS = 3;

    const outSeq = new Map(); // '<source>#<n>' / 'live#<n>' -> output number of a served segment
    const discontinuities = new Set(); // output numbers that start a discontinuity
    const last = new Map(); // variant -> last playlist served
    let discontinuityBase = 0;
    let nextSeq = -1; // -1: nothing served yet
    let servedUntilMs = -Infinity; // end time of the latest served segment
    let reservedSeq = -1; // first number past every served segment and prefetch hint
    let reservedUntilMs = -Infinity; // estimated end time of the served prefetch hints
    let heldPolls = 0;
    let lastSource = null; // source of the latest newly numbered segment
    // After a switch that kept the broadcast's numbering: the first number the
    // player can't hold yet, where the switch gets its discontinuity; -1 when
    // none is pending. Until then no prefetch hint goes out (a hint can't carry it).
    let switchAt = -1;

    function remember(key, seq) {
        outSeq.set(key, seq);
        if (outSeq.size > MAPPED_SEGMENTS) outSeq.delete(outSeq.keys().next().value);
    }

    function isSegmentTag(line) {
        return line.startsWith('#EXT-X-PROGRAM-DATE-TIME') || line.startsWith('#EXT-X-DATERANGE')
            || line.startsWith('#EXT-X-KEY') || line.startsWith('#EXT-X-BYTERANGE')
            || line.startsWith('#EXT-X-TWITCH-PREFETCH') || line.startsWith('#EXT-X-PRELOAD-HINT');
    }

    function parseNumber(value) {
        const n = parseInt(value, 10);
        return isNaN(n) ? -1 : n;
    }

    // @param variant  the media playlist being polled (its URL)
    // @param fallbackSource  source name when the playlist has no session id
    // @param text  the playlist VAFT is about to serve
    // @param adBreak  inside an ad break (LIVE-SEQUENCE is then not trusted)
    // @return the playlist to serve, or null when no segment is left to serve
    //         (the caller then holds last(variant))
    function rewrite(variant, fallbackSource, text, adBreak) {
        const session = text.match(/X-TV-TWITCH-SESSIONID="([^"]+)"/);
        const source = session ? session[1] : fallbackSource;
        const header = [];
        let pending = [];
        let kept = [];
        let pendingDiscontinuity = false;
        let seenSegment = false;
        let mediaSeq = 0;
        let liveSeq = -1;
        let map = null;
        let index = 0;

        const lines = text.split('\\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].replace(/\\r$/, '');
            if (!line) continue;
            if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                mediaSeq = Math.max(0, parseNumber(line.slice(line.indexOf(':') + 1)));
            } else if (line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) {
                // Trusted only without a break: where an ad window numbers from is unknown.
                liveSeq = adBreak ? -1 : parseNumber(line.slice(line.indexOf(':') + 1));
                header.push(line);
            } else if (line.startsWith('#EXT-X-MAP')) {
                map = line; // applies to every following segment, re-emitted before the first one
            } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
                // re-emitted from our own count
            } else if (line === '#EXT-X-DISCONTINUITY') {
                pendingDiscontinuity = true;
                seenSegment = true;
            } else if (line.startsWith('#EXTINF')) {
                seenSegment = true;
                const uri = i + 1 < lines.length ? lines[++i].trim() : '';
                let startMs = -1;
                for (const tag of pending) {
                    if (tag.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
                        const t = Date.parse(tag.slice(tag.indexOf(':') + 1).trim());
                        startMs = isNaN(t) ? -1 : t;
                    }
                }
                const comma = line.indexOf(',');
                const duration = parseFloat(line.slice(line.indexOf(':') + 1, comma < 0 ? line.length : comma));
                if (uri) {
                    kept.push({
                        sourceSeq: mediaSeq + index,
                        liveSeq: liveSeq < 0 ? -1 : liveSeq + index,
                        tags: pending, extinf: line, uri, map,
                        discontinuity: pendingDiscontinuity,
                        startMs,
                        durationMs: isNaN(duration) ? 0 : Math.round(duration * 1000),
                        seq: -1
                    });
                }
                pendingDiscontinuity = false;
                pending = [];
                index++;
            } else if (!seenSegment && !isSegmentTag(line)) {
                header.push(line);
            } else {
                seenSegment = true;
                pending.push(line);
            }
        }
        const footer = pending; // tags after the last segment (prefetch hints, ENDLIST)
        if (kept.length === 0) return null;

        const escape = heldPolls >= MAX_HELD_POLLS;
        const edge = kept.length - LIVE_EDGE_SEGMENTS;
        let heldBack = false;
        let servedNew = false;
        const numbered = [];
        for (let i = 0; i < kept.length; i++) {
            const s = kept[i];
            const key = source + '#' + s.sourceSeq;
            const liveKey = s.liveSeq >= 0 ? 'live#' + s.liveSeq : null;
            let known = liveKey !== null ? outSeq.get(liveKey) : undefined;
            if (known === undefined) known = outSeq.get(key);
            if (known !== undefined) {
                s.seq = known;
            } else {
                let prev = s.liveSeq >= 0 ? outSeq.get('live#' + (s.liveSeq - 1)) : undefined;
                if (prev === undefined) prev = outSeq.get(source + '#' + (s.sourceSeq - 1));
                if (prev !== undefined && prev + 1 >= nextSeq) {
                    s.seq = prev + 1;
                    if (lastSource !== null && lastSource !== source) {
                        // Same broadcast timeline from another session: mark the switch,
                        // past the prefetch hints already served (they may have been an ad).
                        switchAt = Math.max(s.seq, reservedSeq);
                        say(String(source).slice(0, 16) + ' lines up at ' + s.seq + ', switch marked at ' + switchAt);
                    }
                } else if (nextSeq < 0) {
                    s.seq = s.sourceSeq;
                } else if (s.startMs >= 0 && servedUntilMs !== -Infinity
                    && s.startMs + s.durationMs / 2 <= Math.max(servedUntilMs, reservedUntilMs)
                    && !(escape && i >= edge)) {
                    // Another source's window reaches back over time already played: skip it
                    // (not mapped, so later polls skip it too).
                    heldBack = true;
                    continue;
                } else {
                    // Gap or another source: continue after anything the player may hold
                    // (prefetched numbers too), mark the jump.
                    s.seq = Math.max(nextSeq, reservedSeq);
                    discontinuities.add(s.seq);
                    switchAt = -1;
                    say(String(source).slice(0, 16) + ' jumps to ' + s.seq + (escape ? ' (time check dropped)' : ''));
                }
                if (s.discontinuity) discontinuities.add(s.seq);
                if (switchAt >= 0 && s.seq >= switchAt) {
                    discontinuities.add(s.seq);
                    switchAt = -1;
                }
                lastSource = source;
                servedNew = true;
            }
            remember(key, s.seq);
            if (liveKey !== null) remember(liveKey, s.seq);
            numbered.push(s);
            nextSeq = Math.max(nextSeq, s.seq + 1);
            if (s.startMs >= 0) servedUntilMs = Math.max(servedUntilMs, s.startMs + s.durationMs);
        }
        if (servedNew) {
            heldPolls = 0;
        } else if (heldBack && ++heldPolls === MAX_HELD_POLLS) {
            say(String(source).slice(0, 16) + ' held back ' + heldPolls + ' polls in a row by time');
        }
        kept = numbered;
        if (kept.length === 0) return null;
        // A playlist numbers its segments consecutively: drop older ones before a gap.
        for (let i = kept.length - 1; i > 0; i--) {
            if (kept[i].seq !== kept[i - 1].seq + 1) {
                kept = kept.slice(i);
                break;
            }
        }

        const first = kept[0].seq;
        // Another quality may still serve older mapped segments and their boundaries.
        const oldest = Math.min(first, ...outSeq.values());
        for (const d of [...discontinuities]) {
            if (d < oldest) {
                discontinuities.delete(d);
                discontinuityBase++;
            }
        }
        const playlistDiscontinuityBase = discontinuityBase + [...discontinuities].filter(d => d < first).length;

        const out = [...header, '#EXT-X-MEDIA-SEQUENCE:' + first];
        if (playlistDiscontinuityBase > 0) out.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + playlistDiscontinuityBase);
        let lastMap = null;
        for (const s of kept) {
            if (discontinuities.has(s.seq)) out.push('#EXT-X-DISCONTINUITY');
            if (s.map !== null && s.map !== lastMap) {
                // Before the first segment that uses it, and again when another source brings its own.
                lastMap = s.map;
                out.push(s.map);
            }
            out.push(...s.tags, s.extinf, s.uri);
        }
        let hints = 0;
        for (const line of footer) {
            const isHint = line.startsWith('#EXT-X-TWITCH-PREFETCH:') || line.startsWith('#EXT-X-PRELOAD-HINT:');
            if (isHint && switchAt >= 0) continue;
            out.push(line);
            if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) hints++;
        }
        const tail = kept[kept.length - 1];
        reservedSeq = Math.max(reservedSeq, tail.seq + 1 + hints);
        if (tail.startMs >= 0) reservedUntilMs = Math.max(reservedUntilMs, tail.startMs + tail.durationMs * (1 + hints));
        const playlist = out.join('\\n') + '\\n';
        last.set(variant, playlist);
        return playlist;
    }

    return {
        rewrite,
        last: (variant) => last.get(variant) || null
    };
}

    // ReYohoho: feed VAFT's finished media playlist through the master's sequencer.
    function sequenceM3U8(url, textStr) {
        const streamInfo = StreamInfosByUrl[url];
        if (self.ReyohohoSequencerEnabled === false || !streamInfo || typeof textStr !== 'string' || textStr.indexOf('#EXTINF') === -1) {
            return textStr;
        }
        try {
            if (!streamInfo.ReyohohoSequencer) streamInfo.ReyohohoSequencer = createMediaSequencer(function (msg) { console.log('[ReYohoho] sequencer: ' + msg); });
            const sequencer = streamInfo.ReyohohoSequencer;
            return sequencer.rewrite(url, streamInfo.ActiveBackupPlayerType || 'primary', textStr, !!streamInfo.IsShowingAd)
                || sequencer.last(url) || textStr;
        } catch (e) {
            console.log('[ReYohoho] sequencer failed, serving the VAFT playlist: ' + e);
            return textStr;
        }
    }
    // Hook fetch() in the worker scope to intercept m3u8 playlist requests and ad segments
    function hookWorkerFetch() {
        console.log('[AD DEBUG] hookWorkerFetch (vaft)');
        const BLANK_MP4 = new Blob([Uint8Array.from(atob('AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA'), c => c.charCodeAt(0))], {type: 'video/mp4'});
        const realFetch = fetch;
        fetch = async function(url, options) {
            if (typeof url === 'string') {
                if (AdSegmentCache.has(url)) {
                    return new Response(BLANK_MP4);
                }
                url = url.trimEnd();
                // A server can send HTTP 200 and never finish the body. Bound live playlist
                // reads while retaining the player's own cancellation on source changes.
                const liveMaster = url.includes('/channel/hls/') && !url.includes('picture-by-picture');
                if ((liveMaster || StreamInfosByUrl[url]) && typeof AbortSignal !== 'undefined'
                    && AbortSignal.timeout && AbortSignal.any) {
                    const deadline = AbortSignal.timeout(8000);
                    const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
                    options = { ...options, signal };
                }
                if (!liveMaster && (url.endsWith('m3u8') || StreamInfosByUrl[url])) {
                    return new Promise(function(resolve, reject) {
                        const processAfter = async function(response) {
                            if (response.status === 200) {
                                resolve(new Response(sequenceM3U8(url, await processM3U8(url, await response.text(), realFetch))));
                            } else {
                                resolve(response);
                            }
                        };
                        realFetch(url, options).then(function(response) {
                            return processAfter(response);
                        })['catch'](function(err) {
                            reject(err);
                        });
                    });
                } else if (liveMaster) {
                    V2API = url.includes('/api/v2/');
                    const parsedUrl = new URL(url);
                    const channelName = parsedUrl.pathname.match(/([^\\/]+)(?=\\.\\w+$)/)?.[0];
                    if (ForceAccessTokenPlayerType) {
                        // parent_domains is used to determine if the player is embeded and stripping it gets rid of fake ads
                        parsedUrl.searchParams.delete('parent_domains');
                        url = parsedUrl.toString();
                    }
                    return new Promise(function(resolve, reject) {
                        const processAfter = async function(response) {
                            if (response.status == 200) {
                                const encodingsM3u8 = await response.text();
                                const serverTime = getServerTimeFromM3u8(encodingsM3u8);
                                let streamInfo = StreamInfos[channelName];
                                if (!encodingsM3u8.includes('#EXT-X-STREAM-INF:')) {
                                    resolve(new Response(encodingsM3u8));
                                    return;
                                }
                                if (streamInfo?.EncodingsM3U8 !== encodingsM3u8) {
                                    // Re-index the fresh signed URLs locally. The previous CDN can be unreachable.
                                    if (streamInfo?.EncodingsM3U8) {
                                        for (const old of streamInfo.EncodingsM3U8.split(/\\r?\\n/)) {
                                            if (StreamInfosByUrl[old] === streamInfo) delete StreamInfosByUrl[old];
                                        }
                                    }
                                    if (!streamInfo || streamInfo.LoggedOfflineTransition) {
                                        HasTriggeredPlayerReload = false;
                                        StreamInfos[channelName] = streamInfo = createStreamInfo(channelName, encodingsM3u8, parsedUrl.search);
                                    } else {
                                        streamInfo.EncodingsM3U8 = encodingsM3u8;
                                        streamInfo.UsherParams = parsedUrl.search;
                                        streamInfo.Urls = Object.create(null);
                                        streamInfo.ResolutionList = [];
                                        streamInfo.ModifiedM3U8 = null;
                                    }
                                    const lines = encodingsM3u8.split(/\\r?\\n/);
                                    for (let i = 0; i < lines.length - 1; i++) {
                                        if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1].includes('.m3u8')) {
                                            const attributes = parseAttributes(lines[i]);
                                            const resolution = attributes['RESOLUTION'];
                                            if (resolution) {
                                                const resolutionInfo = {
                                                    Resolution: resolution,
                                                    FrameRate: attributes['FRAME-RATE'],
                                                    // || '' like the three below: CODECS is optional on a STREAM-INF line,
                                                    // and this entry is pushed whenever RESOLUTION is present. Leaving it
                                                    // undefined is what let a direct .startsWith() reader throw and hang the
                                                    // master-playlist fetch. Keep every field in this object string-valued.
                                                    Codecs: attributes['CODECS'] || '',
                                                    // AUDIO/VIDEO/SUBTITLES groups are copied onto the rewritten STREAM-INF
                                                    // line during HEVC→AVC fallback so the variant references matching media
                                                    // groups (mirrors TTV-AB v6.7.5 parser fix). Without these, the rewritten
                                                    // line keeps the original HEVC variant's group ids, which point at audio
                                                    // tracks the AVC backup may not carry — black screen / audio desync.
                                                    Audio: attributes['AUDIO'] || '',
                                                    Video: attributes['VIDEO'] || '',
                                                    Subtitles: attributes['SUBTITLES'] || '',
                                                    Url: lines[i + 1]
                                                };
                                                streamInfo.Urls[lines[i + 1]] = resolutionInfo;
                                                streamInfo.ResolutionList.push(resolutionInfo);
                                            }
                                            StreamInfosByUrl[lines[i + 1]] = streamInfo;
                                        }
                                    }
                                    if (streamInfo.ResolutionList.length === 0) {
                                        console.log('[AD DEBUG] No resolutions parsed from encodings m3u8 — Twitch may have changed the format');
                                    }
                                    // Codec-safe swap-target pool = AVC (H.264) only. Mirrors TTV-AB v12.0.9 /
                                    // parser.ts _isEnhancedCodecString: AV1 ('av0*') is an "enhanced" codec that can go
                                    // BLACK for the whole ad break on some browsers/hardware (GosuDRM/TTV-AB #47), exactly
                                    // like HEVC — so AV1 must NOT be a swap target. If a stream has no AVC at all
                                    // (enhanced-only), this list is empty and the swap below simply doesn't fire — we leave
                                    // the stream untouched, matching TTV-AB's all-enhanced short-circuit.
                                    const decodableResolutionList = streamInfo.ResolutionList.filter((element) => videoCodecFamily(element.Codecs) === 'avc');
                                    // Fire when ANY enhanced variant (HEVC or AV1) is present and we have a decodable (AVC)
                                    // target. Adding av0 here fixes native-AV1 streams that previously never triggered a
                                    // swap and played AV1 straight into the ad-break black screen.
                                    if (AlwaysReloadPlayerOnAd || (decodableResolutionList.length > 0 && streamInfo.ResolutionList.some((element) => { const f = videoCodecFamily(element.Codecs); return f === 'hevc' || f === 'av1'; }) && !SkipPlayerReloadOnHevc)) {
                                        // Replace OR append a STREAM-INF attribute (replace if present, append after a comma if absent).
                                        // Used below to copy AUDIO/VIDEO/SUBTITLES groups from the closest non-HEVC variant onto the
                                        // rewritten HEVC line, matching TTV-AB v6.7.5's parser fix.
                                        const replaceOrAppendStreamInfAttr = (line, key, value) => {
                                            if (typeof value !== 'string' || !value) return line;
                                            const escaped = value.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
                                            const next = key + '="' + escaped + '"';
                                            const pattern = new RegExp('(^|,)' + key + '=("[^"]*"|[^,]*)');
                                            return pattern.test(line) ? line.replace(pattern, '$1' + next) : line + ',' + next;
                                        };
                                        if (decodableResolutionList.length > 0) {
                                            for (let i = 0; i < lines.length - 1; i++) {
                                                if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                                                    const resSettings = parseAttributes(lines[i].substring(lines[i].indexOf(':') + 1));
                                                    const codecsKey = 'CODECS';
                                                    const lineFamily = videoCodecFamily(resSettings[codecsKey]);
                                                    if (lineFamily === 'hevc' || lineFamily === 'av1') {
                                                        const oldResolution = resSettings['RESOLUTION'];
                                                        const [targetWidth, targetHeight] = oldResolution.split('x').map(Number);
                                                        const targetArea = targetWidth * targetHeight;
                                                        let newResolutionInfo = null;
                                                        let closestDiff = Infinity;
                                                        for (let j = 0; j < decodableResolutionList.length; j++) {
                                                            const candidate = decodableResolutionList[j];
                                                            const [streamWidth, streamHeight] = candidate.Resolution.split('x').map(Number);
                                                            const diff = Math.abs((streamWidth * streamHeight) - targetArea);
                                                            if (diff < closestDiff) {
                                                                closestDiff = diff;
                                                                newResolutionInfo = candidate;
                                                            }
                                                        }
                                                        console.log('ModifiedM3U8 swap ' + resSettings[codecsKey] + ' to ' + newResolutionInfo.Codecs + ' oldRes:' + oldResolution + ' newRes:' + newResolutionInfo.Resolution);
                                                        lines[i] = lines[i].replace(/CODECS="[^"]+"/, \`CODECS="\${newResolutionInfo.Codecs}"\`);
                                                        // Copy media-group attributes from the closest non-HEVC variant so the
                                                        // rewritten line references audio/video/subtitle tracks the AVC backup
                                                        // actually carries. TTV-AB v6.7.5 parser fix.
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'AUDIO', newResolutionInfo.Audio);
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'VIDEO', newResolutionInfo.Video);
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'SUBTITLES', newResolutionInfo.Subtitles);
                                                        lines[i + 1] = newResolutionInfo.Url + ' '.repeat(i + 1);// The stream doesn't load unless each url line is unique
                                                    }
                                                }
                                            }
                                        }
                                        if (decodableResolutionList.length > 0 || AlwaysReloadPlayerOnAd) {
                                            streamInfo.ModifiedM3U8 = lines.join('\\n');
                                        }
                                    }
                                }
                                streamInfo.LastSeenAt = Date.now();
                                // Note: do NOT set streamInfo.LastPlayerReload here. It was previously
                                // set unconditionally on new stream session creation, which caused the
                                // first end-of-break reload of every new channel to be blocked by
                                // cooldown — the cooldown check treated the session-creation timestamp
                                // as a recent reload, even though no reload had actually occurred.
                                if (!streamInfo.ModifiedM3U8) streamInfo.IsUsingModifiedM3U8 = false;
                                streamInfo.ReyohohoSequencer = null;// ReYohoho: a new player instance starts its numbering afresh
                                resolve(new Response(replaceServerTimeInM3u8(streamInfo.IsUsingModifiedM3U8 ? streamInfo.ModifiedM3U8 : streamInfo.EncodingsM3U8, serverTime)));
                            } else {
                                resolve(response);
                            }
                        };
                        realFetch(url, options).then(function(response) {
                            return processAfter(response);
                        })['catch'](function(err) {
                            reject(err);
                        });
                    });
                }
            }
            return realFetch.apply(this, arguments);
        };
    }
    function getServerTimeFromM3u8(encodingsM3u8) {
        if (V2API) {
            const matches = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
            return matches && matches.length > 1 ? matches[1] : null;
        }
        const matches = encodingsM3u8.match(/SERVER-TIME="([0-9.]+)"/);
        return matches && matches.length > 1 ? matches[1] : null;
    }
    function replaceServerTimeInM3u8(encodingsM3u8, newServerTime) {
        if (V2API) {
            return newServerTime ? encodingsM3u8.replace(/(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/, \`$1\${newServerTime}$2\`) : encodingsM3u8;
        }
        return newServerTime ? encodingsM3u8.replace(/(SERVER-TIME=")[0-9.]+"/, \`SERVER-TIME="\${newServerTime}"\`) : encodingsM3u8;
    }
    function hasAdTags(textStr) {
        // ReYohoho: twitch-trigger alone also rides clean live playlists, so it needs a non-",live" segment.
        const trigger = 'EXT-X-DATERANGE:CLASS="twitch-trigger"';
        if (AdSignifiers.some((s) => s && s !== trigger && textStr.includes(s))) return true;
        return textStr.includes(trigger) && /^#EXTINF:(?![^\\n]*,live)/m.test(textStr);
    }
    // Spoof ad completion to Twitch's GQL endpoint when an ad break is detected.
    // Twitch's player would normally fire video_ad_impression / video_ad_quartile_complete
    // / video_ad_pod_complete beacons as the ad plays. With ad-blocking, those beacons
    // never fire. Spoofing them mimics the "ad played normally" signal, potentially
    // reducing detection escalation. RADS-token extracted from the stitched-ad DATERANGE
    // line. Failures swallowed — never block normal ad-block flow.
    function notifyAdComplete(textStr, streamInfo) {
        try {
            // Each ad in a pod has its OWN #EXT-X-DATERANGE:ID="stitched-ad-..." line
            // with its own RADS-token, ad-id, creative-id, line-item-id, position, etc.
            // Twitch reveals each ad's DATERANGE only when that ad starts playing, so a
            // 6-ad pod surfaces ONE ad per m3u8 poll across the break. This function is
            // called on every ad-laden poll; streamInfo.SpoofedAdIds dedups across polls
            // so each ad is spoofed exactly once as it appears (full N/N pod coverage).
            const matches = [...textStr.matchAll(/#EXT-X-DATERANGE:(ID="stitched-ad-[^\\n]+)\\n/g)];
            if (matches.length === 0) {
                if (!notifyAdComplete.loggedNoMatch) {
                    notifyAdComplete.loggedNoMatch = true;
                    const dateRangeLine = textStr.match(/#EXT-X-DATERANGE:[^\\n]{0,200}/);
                    console.log('[AD DEBUG] notifyAdComplete: no stitched-ad DATERANGE match. Sample DATERANGE: ' + (dateRangeLine ? dateRangeLine[0] : 'none found'));
                }
                return;
            }
            const spoofedSet = (streamInfo && streamInfo.SpoofedAdIds) || null;
            // True pod size from the m3u8 attribute (present on each DATERANGE); fall
            // back to visible-match count if absent. Keeps total_ads consistent across
            // all ads in the pod even though they surface one poll at a time.
            const podLenMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\\d+)"/);
            const podLength = podLenMatch ? parseInt(podLenMatch[1], 10) : matches.length;
            // Hot-path early-out: notifyAdComplete now runs every ad-laden poll, and a
            // long multi-ad break has hundreds of polls AFTER the whole pod is already
            // spoofed. Once the dedup set covers the pod, every remaining poll is pure
            // waste — bail before the per-match parseAttributes loop. (size at entry is
            // before this poll's additions, so the poll that completes the pod still
            // runs and attaches pod_complete; only subsequent polls short-circuit.)
            if (spoofedSet && spoofedSet.size >= podLength) {
                return;
            }
            let newSpoofed = 0;
            let firstRollType = '';
            let podCompleteSent = false;
            for (let i = 0; i < matches.length; i++) {
                // Cheap ID pre-extract for the dedup check — the DATERANGE capture
                // always starts with ID="stitched-ad-<UUID>". Checking the dedup set
                // before the full parseAttributes() avoids re-parsing every already-
                // spoofed ad's attribute string on each poll during the spoofing phase.
                const idMatch = matches[i][1].match(/^ID="([^"]+)"/);
                const stitchedAdId = idMatch ? idMatch[1] : '';
                // Multi-poll dedup: skip ads already spoofed earlier this break.
                if (spoofedSet && stitchedAdId && spoofedSet.has(stitchedAdId)) {
                    continue;
                }
                const attr = parseAttributes(matches[i][1]);
                const radToken = attr['X-TV-TWITCH-AD-RADS-TOKEN'];
                if (!radToken) {
                    if (i === 0 && !notifyAdComplete.loggedNoToken) {
                        notifyAdComplete.loggedNoToken = true;
                        console.log('[AD DEBUG] notifyAdComplete: matched DATERANGE but no RADS token. Attributes: ' + Object.keys(attr).join(', '));
                    }
                    continue;
                }
                const rollType = (attr['X-TV-TWITCH-AD-ROLL-TYPE'] || '').toLowerCase();
                if (!firstRollType) firstRollType = rollType;
                // Prefer m3u8's explicit pod-position when present (e.g. X-TV-TWITCH-AD-POD-POSITION="2");
                // fall back to iteration index for older formats.
                const adPosition = parseInt(attr['X-TV-TWITCH-AD-POD-POSITION'] || String(i), 10);
                // Payload internally consistent with the events we claim happened. Sending
                // quartile_complete{4} + pod_complete = "watched 100% of the ad to completion."
                // Pairing that with mute=true / volume=0 / visible=false / duration=0 is the
                // obvious cross-validation flag if Twitch ever audits. Mirror a normal-viewer
                // state: audio on, visible, full duration. Duration comes from the m3u8
                // attribute when present (fallback 0 keeps the previous behavior if missing).
                const adDuration = parseInt(attr['X-TV-TWITCH-AD-DURATION'] || '0', 10) || 0;
                const payload = {
                    stitched: true,
                    ad_id: stitchedAdId,
                    roll_type: rollType,
                    creative_id: attr['X-TV-TWITCH-AD-CREATIVE-ID'] || '',
                    order_id: attr['X-TV-TWITCH-AD-ORDER-ID'] || '',
                    line_item_id: attr['X-TV-TWITCH-AD-LINE-ITEM-ID'] || '',
                    player_mute: false,
                    player_volume: 1.0,
                    visible: true,
                    duration: adDuration,
                    ad_position: adPosition,
                    total_ads: podLength
                };
                // Batch all 6 events for this ad into one GQL POST. Twitch's endpoint
                // supports JSON-array batched operations natively. Reduces request count
                // 6× and avoids the bot-like fingerprint of firing 6 separate requests
                // in rapid succession.
                const makePacket = (event, extra) => ({
                    operationName: 'ClientSideAdEventHandling_RecordAdEvent',
                    variables: { input: { eventName: event, eventPayload: JSON.stringify({ ...payload, ...extra }), radToken } },
                    extensions: { persistedQuery: { version: 1, sha256Hash: '7e6c69e6eb59f8ccb97ab73686f3d8b7d85a72a0298745ccd8bfc68e4054ca5b' } }
                });
                // Mark this ad spoofed BEFORE building the batch so the pod-complete
                // size check below reflects it.
                if (spoofedSet && stitchedAdId) spoofedSet.add(stitchedAdId);
                const batch = [
                    makePacket('video_ad_impression'),
                    makePacket('video_ad_quartile_complete', { quartile: 1 }),
                    makePacket('video_ad_quartile_complete', { quartile: 2 }),
                    makePacket('video_ad_quartile_complete', { quartile: 3 }),
                    makePacket('video_ad_quartile_complete', { quartile: 4 }),
                ];
                // pod_complete fires ONCE per pod — not per ad. A real player sends a
                // single pod_complete after the whole pod finishes; emitting it on every
                // ad (6× for a 6-ad pod) is itself a fingerprint. Attach it to the ad
                // that brings the dedup set up to the true pod size (the last ad). If
                // the pod never fully surfaces (some DATERANGEs missed / break ended
                // early) pod_complete is correctly never sent — a real player wouldn't
                // claim pod completion it didn't reach either. Defensive fallback (no
                // dedup set): keep per-ad pod_complete so the signal isn't lost.
                if (!spoofedSet || spoofedSet.size === podLength) {
                    batch.push(makePacket('video_ad_pod_complete'));
                    podCompleteSent = true;
                }
                // Surveil GQL response status — distinguishes "spoof fired, accepted" from
                // "spoof fired, Twitch rejected" (400/403/429/5xx). The .catch only fires for
                // network errors / timeouts; non-200 status resolves normally. Without this,
                // detection escalation (Twitch starts rejecting spoof beacons) would be a
                // silent failure mode invisible in field logs. Once-per-session guard prevents
                // spam if rate-limit kicks in across consecutive breaks.
                gqlRequest(batch).then(response => {
                    if (response && response.status !== 200 && !notifyAdComplete.loggedBadStatus) {
                        notifyAdComplete.loggedBadStatus = true;
                        console.log('[AD DEBUG] notifyAdComplete: GQL response status ' + response.status + ' — spoof may be rejected/rate-limited');
                    }
                }).catch(() => {});
                newSpoofed++;
            }
            if (newSpoofed > 0) {
                const total = spoofedSet ? spoofedSet.size : newSpoofed;
                // src= which stream the spoofed DATERANGEs came from (primary vs a
                // committed backup player-type) — surfaces the stream-swap ad-ID
                // mixing limitation: a pod that spoofs across primary+backup shows
                // src changing mid-pod. pod-complete= whether this poll attached the
                // single video_ad_pod_complete (lets you confirm pod completion
                // explicitly instead of inferring it from the total/POD ratio).
                const src = (streamInfo && streamInfo.ActiveBackupPlayerType) || 'primary';
                console.log('[AD DEBUG] Spoofed ad completion for ' + newSpoofed + ' new ad(s) (' + total + '/' + podLength + ' pod) — roll: ' + firstRollType + ', src: ' + src + ', pod-complete: ' + (podCompleteSent ? 'yes' : 'no'));
            }
        } catch (err) {
            console.log('[AD DEBUG] Ad completion spoof failed: ' + err.message);
        }
    }
    function getMatchedAdSignifiers(textStr) {
        return AdSignifiers.filter((s) => textStr.includes(s));
    }
    // Remove ad segments from an m3u8 playlist and cache their URLs for replacement
    function stripAdSegments(textStr, stripAllSegments, streamInfo) {
        let hasStrippedAdSegments = false;
        let inCueOut = false;
        const liveSegments = [];
        const lines = textStr.split(/\\r?\\n/);
        // URI-only recovery cannot preserve an fMP4 fragment's initialization map.
        const hasMap = lines.some(line => line.startsWith('#EXT-X-MAP:'));
        if (hasMap) streamInfo.RecoverySegments = [];
        const newAdUrl = 'https://twitch.tv';
        // Log ad tracking attribute names once per stream (helps identify new beacons)
        if (!streamInfo.HasLoggedAdAttributes) {
            const adAttrs = textStr.match(/X-TV-TWITCH-AD[A-Z-]*(?==")/g);
            if (adAttrs && adAttrs.length > 0) {
                streamInfo.HasLoggedAdAttributes = true;
                console.log('[AD DEBUG] Ad tracking attributes seen: ' + [...new Set(adAttrs)].join(', '));
            }
        }
        // Log potential ad markers that aren't in AdSignifiers (candidates for future inclusion)
        if (!streamInfo.HasLoggedUnknownSignifiers) {
            const candidates = new Set();
            let sm;
            const classRe = /EXT-X-DATERANGE:[^\\n]*CLASS="(twitch-[^"]+)"/g;
            while ((sm = classRe.exec(textStr)) !== null) {
                candidates.add('EXT-X-DATERANGE:CLASS="' + sm[1] + '"');
            }
            const tagRe = /(SCTE35-[A-Z-]+|EXT-X-CUE-[A-Z-]+)/g;
            while ((sm = tagRe.exec(textStr)) !== null) {
                candidates.add(sm[1]);
            }
            // Substring check (not exact): a candidate is "known" if any AdSignifier
            // appears within it. This handles prefix signifiers like 'twitch-stitched'
            // covering 'EXT-X-DATERANGE:CLASS="twitch-stitched-ad"' etc.
            const unknown = [...candidates].filter(c =>
                !AdSignifiers.some(s => s && c.includes(s)) &&
                !KnownNonAdSignifiers.some(s => s && c.includes(s))
            );
            if (unknown.length > 0) {
                streamInfo.HasLoggedUnknownSignifiers = true;
                console.log('[AD DEBUG] Potential ad markers seen but not in AdSignifiers: ' + unknown.join(', ') + ' (candidates for future inclusion)');
            }
        }
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            // Track SCTE-35 CUE-OUT/CUE-IN ad boundaries
            if (line.includes('EXT-X-CUE-OUT')) {
                if (!inCueOut) {
                    console.log('[AD DEBUG] SCTE-35 CUE-OUT — ad boundary entered');
                }
                inCueOut = true;
            } else if (line.includes('EXT-X-CUE-IN')) {
                if (inCueOut) {
                    console.log('[AD DEBUG] SCTE-35 CUE-IN — ad boundary exited');
                }
                inCueOut = false;
            }
            // Remove tracking urls which appear in the overlay UI
            lines[i] = line.replaceAll(TwitchAdUrlRewriteRegex, \`$1\${newAdUrl}$2\`);
            const isLiveSegment = line.includes(',live');
            if (i < lines.length - 1 && line.startsWith('#EXTINF') && (!isLiveSegment || stripAllSegments || AllSegmentsAreAdSegments || inCueOut)) {
                const segmentUrl = lines[i + 1];
                if (!AdSegmentCache.has(segmentUrl)) {
                    streamInfo.NumStrippedAdSegments++;
                }
                AdSegmentCache.set(segmentUrl, Date.now());
                hasStrippedAdSegments = true;
            } else if (i < lines.length - 1 && line.startsWith('#EXTINF') && AdSegmentURLPatterns.some((p) => lines[i + 1].includes(p))) {
                console.log('[AD DEBUG] Ad segment detected via URL pattern: ' + lines[i + 1]);
                AdSegmentCache.set(lines[i + 1], Date.now());
                hasStrippedAdSegments = true;
                streamInfo.NumStrippedAdSegments++;
            } else if (i < lines.length - 1 && line.startsWith('#EXTINF') && isLiveSegment) {
                liveSegments.push({ extinf: line, url: lines[i + 1] });
            } else if (line.startsWith('#EXT-X-PART:')) {
                // LL-HLS part: URI is inline as an attribute. Strip if it matches a known
                // ad URL (already in cache from a parallel EXTINF strip, or matches a URL pattern).
                // Without this, the player may use the parts path to fetch ad media via low-latency.
                const partUriMatch = line.match(UriAttributeRegex);
                const partUri = partUriMatch ? partUriMatch[1] : '';
                if (partUri && (AdSegmentCache.has(partUri) || AdSegmentURLPatterns.some((p) => partUri.includes(p)))) {
                    AdSegmentCache.set(partUri, Date.now());
                    lines[i] = '';
                    hasStrippedAdSegments = true;
                }
            } else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:') || line.startsWith('#EXT-X-PRELOAD-HINT:')) {
                // LL-HLS prefetch/preload hints can point at upcoming ad segments before any
                // EXTINF line or ad signifier has materialized in the playlist. If we only
                // strip prefetch hints AFTER hasStrippedAdSegments is set, the first poll of
                // an ad break can leak a prefetch hint pointing at an ad URL — the player
                // then pre-fetches ad media via the LL-HLS path before our usual strip catches
                // up, producing an ad flash. Detect the ad URL here so hasStrippedAdSegments
                // flips on the first poll and the post-loop unconditional prefetch strip fires.
                // Ported from TTV-AB 52b41b4.
                // Format: '#EXT-X-TWITCH-PREFETCH:https://url/here.ts' (raw URL after the colon)
                //     or: '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="url"' (URI attribute)
                let hintUrl = '';
                if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    hintUrl = line.substring('#EXT-X-TWITCH-PREFETCH:'.length).trim();
                } else {
                    const hintMatch = line.match(/URI="([^"]+)"/);
                    hintUrl = hintMatch ? hintMatch[1] : '';
                }
                if (hintUrl && (AdSegmentCache.has(hintUrl) || AdSegmentURLPatterns.some((p) => hintUrl.includes(p)))) {
                    AdSegmentCache.set(hintUrl, Date.now());
                    hasStrippedAdSegments = true;
                }
            }
        }
        // Moved out of the per-line loop: a per-line scan for any signifier is
        // semantically equivalent to a single full-text scan, since the check has
        // no line-level state — it just flips hasStrippedAdSegments = true on first
        // match. One scan instead of N_lines * N_signifiers scans (~100x fewer
        // includes() calls on a typical 100-line m3u8).
        if (!hasStrippedAdSegments && hasAdTags(textStr)) {
            hasStrippedAdSegments = true;
        }
        if (hasStrippedAdSegments) {
            for (let i = 0; i < lines.length; i++) {
                // No low latency during ads (otherwise it's possible for the player to prefetch and display ad segments)
                if (lines[i].startsWith('#EXT-X-TWITCH-PREFETCH:') || lines[i].startsWith('#EXT-X-PRELOAD-HINT:')) {
                    lines[i] = '';
                }
            }
        } else {
            streamInfo.NumStrippedAdSegments = 0;
        }
        // Cache live segments for recovery (plus the MEDIA-SEQUENCE of the oldest cached segment,
        // so the player accepts injected recovery segments as the correct position in the stream)
        if (liveSegments.length > 0 && !hasMap) {
            streamInfo.RecoverySegments = liveSegments.slice(-6);
            const seq = parseInt((textStr.match(/#EXT-X-MEDIA-SEQUENCE:(\\d+)/) || [])[1]);
            if (!isNaN(seq)) {
                streamInfo.RecoveryStartSeq = seq + Math.max(0, liveSegments.length - streamInfo.RecoverySegments.length);
            }
        }
        // If all segments were stripped, try to prevent black screen via recovery content.
        // Prefer the full-playlist snapshot from a recent non-ad poll (mirrors TTV-AB
        // LastCleanNativeM3U8 approach) — gives the player 4-6 live segments worth of
        // content vs the thin per-segment recovery cache. Falls back to the per-segment
        // cache if the snapshot is stale or missing.
        if (hasStrippedAdSegments && liveSegments.length === 0) {
            streamInfo.ConsecutiveAllStrippedPolls = (streamInfo.ConsecutiveAllStrippedPolls || 0) + 1;
            streamInfo.TotalAllStrippedPolls = (streamInfo.TotalAllStrippedPolls || 0) + 1;
            if (!streamInfo.FreezeStartedAt) streamInfo.FreezeStartedAt = Date.now();
            // Primary: fresh full-playlist snapshot (< 1.5s old, must not itself contain ad markers)
            const snapshotAge = streamInfo.LastCleanNativePlaylistAt ? (Date.now() - streamInfo.LastCleanNativePlaylistAt) : Infinity;
            // Post-ad re-entry guard (mirrors TTV-AB v9.1.3): on a consecutive break that re-enters
            // within the 8s post-ad reload window, the snapshot can straddle the end-of-break reload
            // boundary and replay stale content from the previous cycle. Skip it and fall through to
            // the per-segment recovery cache, which is rebuilt from the current break's polls.
            const recentReloadReentry = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < 8000;
            if (streamInfo.LastCleanNativeM3U8 && snapshotAge <= 1500 && !recentReloadReentry && !hasAdTags(streamInfo.LastCleanNativeM3U8)) {
                console.log('[AD DEBUG] All segments stripped — reusing last clean native playlist (' + snapshotAge + 'ms old)');
                streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
                return streamInfo.LastCleanNativeM3U8;
            }
            // Fallback: per-segment recovery cache (existing behavior)
            if (!hasMap && streamInfo.RecoverySegments && streamInfo.RecoverySegments.length > 0) {
                console.log('[AD DEBUG] All segments stripped — restoring ' + streamInfo.RecoverySegments.length + ' recovery segments');
                if (streamInfo.RecoveryStartSeq !== undefined) {
                    for (let j = 0; j < lines.length; j++) {
                        if (lines[j].startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                            lines[j] = '#EXT-X-MEDIA-SEQUENCE:' + streamInfo.RecoveryStartSeq;
                            break;
                        }
                    }
                }
                for (let j = 0; j < streamInfo.RecoverySegments.length; j++) {
                    lines.push(streamInfo.RecoverySegments[j].extinf);
                    lines.push(streamInfo.RecoverySegments[j].url);
                }
            }
        } else if (liveSegments.length > 0) {
            // Reset freeze counter when live segments are available
            streamInfo.ConsecutiveAllStrippedPolls = 0;
        }
        streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
        const now = Date.now();
        // Throttle cache prune to once per 60s. The 120s TTL gives plenty of headroom
        // and scanning the full cache on every m3u8 poll adds up during heavy ad break
        // sequences (LL-HLS can poll multiple times per second). Ported from TTV-AB.
        if (!streamInfo.LastAdCachePruneAt || now - streamInfo.LastAdCachePruneAt > 60000) {
            streamInfo.LastAdCachePruneAt = now;
            AdSegmentCache.forEach((value, key, map) => {
                if (value < now - 120000) {
                    map.delete(key);
                }
            });
            // Bound the cache to prevent unbounded growth on long sessions. Each entry is
            // a URL string + Date.now() timestamp (~200-300 bytes); over a multi-hour session
            // with frequent ad breaks, the Map can reach MB-scale. When size > 1000, evict
            // the oldest 200 entries (Map iteration order is insertion order, so FIFO).
            // Old ad URLs are unlikely to be requested again; if they are, they'll be
            // re-cached via the strip path normally.
            if (AdSegmentCache.size > 1000) {
                let evicted = 0;
                for (const url of AdSegmentCache.keys()) {
                    AdSegmentCache.delete(url);
                    if (++evicted >= 200) break;
                }
                if (!streamInfo.LoggedAdCacheSize1k) {
                    streamInfo.LoggedAdCacheSize1k = true;
                    console.log('[AD DEBUG] AdSegmentCache exceeded 1000 entries — evicted oldest ' + evicted + ' (now ' + AdSegmentCache.size + ')');
                }
            }
        }
        return lines.join('\\n');
    }
    // Find the closest matching stream URL for a given resolution from a master m3u8
    // Video codec family from an m3u8 CODECS attribute. Returns 'unknown' for a missing or
    // unrecognised attribute rather than throwing — a variant without CODECS used to blow up
    // the raw .startsWith() checks below and hang the master-playlist fetch. Ported from
    // testing v674. Serialized into the worker blob — must not reference outer-scope variables.
    function videoCodecFamily(codecs) {
        if (!codecs) return 'unknown';
        // Scan every comma-separated entry rather than assuming the video codec is listed
        // first — an audio-first CODECS value would otherwise silently classify 'unknown'.
        const parts = String(codecs).toLowerCase().split(',');
        for (let i = 0; i < parts.length; i++) {
            const c = parts[i].trim();
            if (c.startsWith('avc')) return 'avc';
            if (c.startsWith('hev') || c.startsWith('hvc')) return 'hevc';
            if (c.startsWith('av0')) return 'av1';
        }
        return 'unknown';
    }
    function getStreamUrlForResolution(encodingsM3u8, resolutionInfo) {
        const encodingsLines = encodingsM3u8.split(/\\r?\\n/);
        const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);
        const targetCodec = videoCodecFamily(resolutionInfo.Codecs);
        let matchedResolutionUrl = null;
        let matchedFrameRate = false;
        let closestResolutionUrl = null;
        let closestResolutionDifference = Infinity;
        for (let i = 0; i < encodingsLines.length - 1; i++) {
            // Accept v2 API variant URLs which are raw CDN URLs without '.m3u8' in the path.
            // v1 API: next line is '...index-<resolution>.m3u8?...'
            // v2 API: next line is a raw CDN URL like 'https://video-edge-...net/v1/.../chunked/...'
            // without '.m3u8'. Matching only on '.m3u8' would skip v2 variants entirely,
            // causing getStreamUrlForResolution to return null and backup selection to fail.
            const nextLine = encodingsLines[i + 1]?.trim();
            if (encodingsLines[i].startsWith('#EXT-X-STREAM-INF') && nextLine && !nextLine.startsWith('#') && (nextLine.includes('.m3u8') || nextLine.includes('://'))) {
                const attributes = parseAttributes(encodingsLines[i]);
                if (targetCodec !== 'unknown' && videoCodecFamily(attributes['CODECS']) !== targetCodec) continue;
                const resolution = attributes['RESOLUTION'];
                const frameRate = attributes['FRAME-RATE'];
                if (resolution) {
                    if (resolution == resolutionInfo.Resolution && (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))) {
                        matchedResolutionUrl = encodingsLines[i + 1];
                        matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                        if (matchedFrameRate) {
                            return matchedResolutionUrl;
                        }
                    }
                    const [width, height] = resolution.split('x').map(Number);
                    const difference = Math.abs((width * height) - (targetWidth * targetHeight));
                    if (difference < closestResolutionDifference) {
                        closestResolutionUrl = encodingsLines[i + 1];
                        closestResolutionDifference = difference;
                    }
                }
            }
        }
        return matchedResolutionUrl || closestResolutionUrl;
    }
    // Core ad-blocking logic: detect ads in m3u8, fetch backup streams, strip ad segments
    async function processM3U8(url, textStr, realFetch) {
        const streamInfo = StreamInfosByUrl[url];
        if (!streamInfo) {
            return textStr;
        }
        streamInfo.LastSeenAt = Date.now();
        if (HasTriggeredPlayerReload) {
            HasTriggeredPlayerReload = false;
            streamInfo.LastPlayerReload = Date.now();
        }
        // Detection diagnostic: if Twitch shuts a stream down (anti-ad-block detection
        // response observed in field reports), the m3u8 transitions to a stream-end shape
        // — \`EXT-X-ENDLIST\` present and no \`#EXTINF:\` segment lines. Log once per stream
        // session so users / bug reporters can include the transition timestamp in repros.
        if (!streamInfo.LoggedOfflineTransition && textStr.includes('#EXT-X-ENDLIST') && !textStr.includes('#EXTINF:')) {
            streamInfo.LoggedOfflineTransition = true;
            console.log('[AD DEBUG] Stream ended / offline shape detected — m3u8 has #EXT-X-ENDLIST with no segments. Possible Twitch detection response, broadcaster ended stream, or natural end-of-broadcast');
        }
        if (!streamInfo.HasCheckedUnknownTags) {
            streamInfo.HasCheckedUnknownTags = true;
            const unknownAdTags = textStr.match(/#EXT[^:\\n]*(?:ad|cue|scte|sponsor)[^:\\n]*/gi);
            if (unknownAdTags) {
                const unknown = unknownAdTags.filter(t => !AdSignifiers.some(s => s && t.includes(s)));
                if (unknown.length > 0) {
                    console.log('[AD DEBUG] Unknown ad-related tags found: ' + [...new Set(unknown)].join(', '));
                }
            }
        }
        const haveAdTags = hasAdTags(textStr) || SimulatedAdsDepth > 0;
        // Cache the clean main stream m3u8 for all-stripped recovery fallback.
        // Updated during non-ad polls (outside of any ad break), so by the time an ad
        // break starts, streamInfo.LastCleanNativeM3U8 holds a snapshot ~1-2 seconds old
        // with several live segments. When heavy SSAI breaks leave the main playlist
        // entirely stripped, stripAdSegments replays this snapshot instead of the thin
        // RecoverySegments array — typically gives the player 4-6 live segments of
        // content to chew on vs the 1-2 cached individual segments.
        // Mirrors TTV-AB src/modules/processor.ts:733-736.
        if (!haveAdTags && !streamInfo.IsShowingAd && textStr.indexOf('#EXTINF') !== -1) {
            streamInfo.LastCleanNativeM3U8 = textStr;
            streamInfo.LastCleanNativePlaylistAt = Date.now();
        }
        if (haveAdTags) {
            // Bounce-tolerant reset: keep PendingAdEndAt alive across short flips back to ad-marked
            // so the slow-path max-wait gate can still fire when bouncing markers prevent
            // CleanPlaylistCount from reaching threshold. Mirrors TTV-AB v6.6.7 #1.
            const adEndStalenessMs = 12000;
            if (streamInfo.PendingAdEndAt && (Date.now() - streamInfo.PendingAdEndAt) < adEndStalenessMs) {
                streamInfo.AdEndBounceCount = (streamInfo.AdEndBounceCount || 0) + 1;
            } else {
                streamInfo.PendingAdEndAt = 0;
                streamInfo.AdEndBounceCount = 0;
            }
            streamInfo.CleanPlaylistCount = 0;
            streamInfo.IsMidroll = textStr.includes('"MIDROLL"') || textStr.includes('"midroll"');
            if (!streamInfo.IsShowingAd) {
                streamInfo.IsShowingAd = true;
                streamInfo.AdBreakStartedAt = Date.now();
                const podLengthMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\\d+)"/);
                const podLength = podLengthMatch ? parseInt(podLengthMatch[1], 10) : 1;
                // Reset early-reload state for new ad break; allow up to one early reload per ad in pod
                streamInfo.PodLength = podLength;
                streamInfo.EarlyReloadTriggered = false;
                streamInfo.EarlyReloadCount = 0;
                streamInfo.EarlyReloadAtPoll = 0;
                // Track high-confidence ad markers to distinguish real ads from false-positive signifier matches
                streamInfo.HasConfirmedAdAttrs = textStr.includes('X-TV-TWITCH-AD-AD-SESSION-ID') || textStr.includes('X-TV-TWITCH-AD-RADS-TOKEN');
                streamInfo.CycleRescuedThisBreak = false;
                streamInfo.LastCommittedBackupPlayerType = null;
                streamInfo.FreezeStartedAt = 0;
                streamInfo.CsaiOnlyThisBreak = false;// Reset sticky CSAI flag for new break
                console.log('[AD DEBUG] Ad detected — type: ' + (streamInfo.IsMidroll ? 'midroll' : 'preroll') + ', channel: ' + streamInfo.ChannelName + ', pod: ' + podLength + ' ad(s) (~' + (podLength * 30) + 's expected), signifiers: ' + getMatchedAdSignifiers(textStr).join(', '));
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: false
                });
            }
            // Spoof ad-completion every ad-laden poll (not just break-start). Twitch
            // discloses each ad's DATERANGE only as that ad starts, so multi-ad pods
            // surface one ad per poll — notifyAdComplete dedups via SpoofedAdIds so
            // each ad is spoofed once across the break (full N/N coverage).
            if (!DisableAdSpoofing) {
                // Defer off the playlist critical path — synchronous matchAll + parse +
                // JSON.stringify here delays the modified-m3u8 return to the player
                // (ad-break stutter). Next tick is fine; spoof beacons aren't time-critical.
                // (GosuDRM TTV-AB v8.0.0 field finding on this same spoof code.)
                setTimeout(() => notifyAdComplete(textStr, streamInfo), 0);
            }
            if (!streamInfo.IsMidroll) {
                const lines = textStr.split(/\\r?\\n/);
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    if (line.startsWith('#EXTINF') && lines.length > i + 1) {
                        if (!line.includes(',live') && !streamInfo.RequestedAds.has(lines[i + 1])) {
                            // Only request one .ts file per .m3u8 request to avoid making too many requests
                            streamInfo.RequestedAds.add(lines[i + 1]);
                            fetch(lines[i + 1]).then((response) => response.blob()).catch(() => {});
                            break;
                        }
                    }
                }
            }
            const currentResolution = streamInfo.Urls[url];
            if (!currentResolution) {
                console.log('Ads will leak due to missing resolution info for ' + url);
                return stripAdSegments(textStr, false, streamInfo);
            }
            // AV1 parity: v68.5.0 added AV1 ('av0*') to the ModifiedM3U8 build on the master
            // side, but this media-playlist trigger still only matched hev/hvc — so a
            // native-AV1 stream built the AVC swap and then never reloaded onto it, playing
            // AV1 straight into the strip path. Ported from testing v674.
            const currentCodecFamily = videoCodecFamily(currentResolution.Codecs);
            const isEnhanced = currentCodecFamily === 'hevc' || currentCodecFamily === 'av1';
            // Post-ad reload-loop guard: at end of break, IsUsingModifiedM3U8 is reset to false.
            // If post-ad continuation markers arrive within ~8s, the next ad-detect fires the
            // HEVC reload AGAIN because the !IsUsingModifiedM3U8 condition is satisfied — causing
            // a redundant player teardown/rebuild cycle ~seconds after the previous reload
            // already settled. Skip the reload if we just reloaded recently; the backup-stream
            // path will handle this break instead.
            const postAdReentryGuardMs = 8000;
            const recentlyReloaded = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < postAdReentryGuardMs;
            if (((isEnhanced && !SkipPlayerReloadOnHevc) || AlwaysReloadPlayerOnAd) && streamInfo.ModifiedM3U8 && !streamInfo.IsUsingModifiedM3U8 && !recentlyReloaded) {
                streamInfo.IsUsingModifiedM3U8 = true;
                streamInfo.LastPlayerReload = Date.now();
                postMessage({
                    key: 'ReloadPlayer'
                });
            }
            // Sticky CSAI fast path: if a prior poll in THIS break already confirmed the break
            // is CSAI-only (all segments live on poll 1), stay on the fast path for the rest
            // of the break. stripAdSegments still handles any real EXTINF ad segments that
            // show up on later polls (they get cached and the fetch hook returns BLANK_MP4),
            // so ads are blocked even without the backup switch. Skipping backup search for
            // the whole CSAI break saves ~20 wasted fetches per break — the backup wouldn't
            // help anyway since every player type has the same CSAI ads. Flag is cleared
            // only at break end (IsShowingAd=false path).
            // Sticky CSAI escape hatch (PreferLowQualityBackup): if the sticky path has
            // been stuck in all-stripped state for too long (~8s), fall through to backup
            // search. Gives heavy-SSAI channels a way out of the sticky freeze by trying
            // Source backups + autoplay fallback instead of sitting in recovery loop.
            if (PreferLowQualityBackup && streamInfo.CsaiOnlyThisBreak && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= 4) {
                const stuckPolls = streamInfo.ConsecutiveAllStrippedPolls;
                const recoveryCacheSize = streamInfo.RecoverySegments?.length || 0;
                const earlyReloadInfo = (streamInfo.EarlyReloadCount || 0) + '/' + Math.max(1, streamInfo.PodLength || 1);
                console.log('[AD DEBUG] Sticky CSAI escape hatch — stuck ' + stuckPolls + ' polls (~' + (stuckPolls * 2) + 's), EarlyReloadCount=' + earlyReloadInfo + ', recovery cache=' + recoveryCacheSize + ' segments, falling through to backup search');
                streamInfo.CsaiOnlyThisBreak = false;
                streamInfo.EscapeHatchFired = true;
            }
            if (streamInfo.CsaiOnlyThisBreak && !streamInfo.IsUsingModifiedM3U8) {
                if (IsAdStrippingEnabled) {
                    textStr = stripAdSegments(textStr, false, streamInfo);
                }
                // Early reload during prolonged freeze — mirrors the check in the normal
                // backup-search path (line ~952) which we'd otherwise skip entirely by
                // returning early from the sticky path. Without this, heavy SSAI breaks
                // on CSAI-confirmed streams leave the player replaying the thin recovery
                // cache for the full break duration (observed: 35.9s freeze on pod-1
                // break, 3 all-stripped polls, 1-segment recovery cache).
                // Bounded to maxEarlyReloads per ad in pod so reload loops are impossible.
                // Check early reload result from previous poll (sticky path returns before the normal-path check)
                if (streamInfo.EarlyReloadAwaitingResult) {
                    streamInfo.EarlyReloadAwaitingResult = false;
                    console.log('[AD DEBUG] Early reload result (sticky path): still ads — continuing recovery loop');
                    streamInfo.EarlyReloadTriggered = false;
                }
                const stickyRecoveryThin = (streamInfo.RecoverySegments?.length || 0) < 3;
                const stickyMaxEarlyReloads = stickyRecoveryThin ? Math.max(2, streamInfo.PodLength || 1) : Math.max(1, streamInfo.PodLength || 1);
                const stickyEffectiveThreshold = stickyRecoveryThin ? 1 : EarlyReloadPollThreshold;
                if (EarlyReloadPollThreshold > 0 && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= stickyEffectiveThreshold && !streamInfo.EarlyReloadTriggered && (streamInfo.EarlyReloadCount || 0) < stickyMaxEarlyReloads) {
                    streamInfo.EarlyReloadTriggered = true;
                    streamInfo.EarlyReloadAwaitingResult = true;
                    streamInfo.EarlyReloadCount = (streamInfo.EarlyReloadCount || 0) + 1;
                    streamInfo.EarlyReloadAtPoll = streamInfo.TotalAllStrippedPolls || streamInfo.ConsecutiveAllStrippedPolls;
                    const stickyReason = stickyRecoveryThin ? ' (thin recovery cache: ' + (streamInfo.RecoverySegments?.length || 0) + ' segments)' : '';
                    console.log('[AD DEBUG] Early reload triggered (sticky path) — ' + streamInfo.ConsecutiveAllStrippedPolls + ' consecutive all-stripped polls' + stickyReason + ' [' + streamInfo.EarlyReloadCount + '/' + stickyMaxEarlyReloads + ']');
                    postMessage({ key: 'ReloadPlayer', kind: 'early' });
                }
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
                    numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                    activeBackupPlayerType: null
                });
                return textStr;
            }
            // CSAI fast path: if all segments in the main stream are live, skip backup search.
            // CSAI ads are delivered outside the m3u8 — the main stream segments are clean.
            // Just strip tracking URLs and return the main stream directly, avoiding the
            // backup stream switch that causes a 20-40s rebuffer gap.
            const mainStreamLines = textStr.split(/\\r?\\n/);
            let hasNonLiveSegment = false;
            for (let i = 0; i < mainStreamLines.length; i++) {
                if (mainStreamLines[i].startsWith('#EXTINF') && !mainStreamLines[i].includes(',live')) {
                    hasNonLiveSegment = true;
                    break;
                }
            }
            // BackupSwapFirst (opt-in): skip sticky CSAI path entirely, always fall through to
            // backup search on ad detect. Mimics TTV-AB's backup-swap-first flow — avoids
            // MediaSource mixing from strip activity (no BLANK_MP4 injection, no recovery
            // segment replay), which users report produces fewer loading circles. Cost: extra
            // fetches on every ad break (token requests for each backup type tried).
            if (!hasNonLiveSegment && !streamInfo.IsUsingModifiedM3U8 && !BackupSwapFirst) {
                streamInfo.CsaiOnlyThisBreak = true;// Mark break as confirmed CSAI so subsequent polls stay on the fast path
                console.log('[AD DEBUG] CSAI fast path — all segments live, skipping backup search');
                if (IsAdStrippingEnabled) {
                    textStr = stripAdSegments(textStr, false, streamInfo);
                }
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
                    numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                    activeBackupPlayerType: null
                });
                return textStr;
            }
            const backupSearchStart = Date.now();
            let backupColdTokenFetches = 0;// diag: cold-cache token round-trips this backup search (0 = warm — encodings cache hit)
            let backupPlayerType = null;
            let backupM3u8 = null;
            let fallbackM3u8 = null;
            let startIndex = 0;
            let isDoingMinimalRequests = false;
            if (streamInfo.LastPlayerReload > Date.now() - PlayerReloadMinimalRequestsTime) {
                // When doing player reload there are a lot of requests which causes the backup stream to load in slow. Briefly prefer using a single version to prevent long delays
                startIndex = PlayerReloadMinimalRequestsPlayerIndex;
                isDoingMinimalRequests = true;
            }
            // Try pinned backup player type first if available
            // When PreferLowQualityBackup is enabled, append 'autoplay' (360p) as a last-resort
            // fallback — mirrors pixeltris's original behavior. Source backups are tried first;
            // autoplay only kicks in when they're all ad-laden. Keeps Source quality when
            // available while guaranteeing a clean backup for heavy SSAI breaks.
            const playerTypesToTry = PreferLowQualityBackup ? [...BackupPlayerTypes, 'autoplay'] : [...BackupPlayerTypes];
            if (streamInfo.PinnedBackupPlayerType) {
                const pinnedIndex = playerTypesToTry.indexOf(streamInfo.PinnedBackupPlayerType);
                if (pinnedIndex > 0) {
                    playerTypesToTry.splice(pinnedIndex, 1);
                    playerTypesToTry.unshift(streamInfo.PinnedBackupPlayerType);
                }
            }
            // FastAutoplayFirstTry: when the immediately prior break committed autoplay via
            // PreferLowQualityBackup escape hatch (all 4 Source types contaminated), this
            // channel is currently SSAI-uniform — Source-tier probes are wasted ~1.5s of
            // buffering. Try autoplay first instead. If autoplay is contaminated this time,
            // iteration falls through to the rest of playerTypesToTry as normal. If a
            // Source-tier type wins (channel recovered), the "Source committed" branch
            // below resets LastBreakUsedEscapeHatch so the next break does normal iteration.
            // Default on as of v67.1.0. Opt-out via twitchAdSolutions_fastAutoplayFirstTry=false.
            //
            // Periodic re-probe: every Nth consecutive fast-autoplay win, force a full
            // Source-tier probe to catch channel recovery (e.g., Twitch reverses universal
            // CSAI delivery). Without this, once a channel hits fast-autoplay it stays on
            // 360p for the entire session — Source-tier is never re-tested so we'd miss
            // a Source-clean break. Costs ~1.5-2s of probe-loop once every N breaks; N=5
            // means ~25-50min between re-probes at typical break density.
            if (FastAutoplayFirstTry && streamInfo.LastBreakUsedEscapeHatch && PreferLowQualityBackup) {
                const FastAutoplayReprobeInterval = 5;
                const consecutive = streamInfo.FastAutoplayConsecutive || 0;
                if (consecutive >= FastAutoplayReprobeInterval) {
                    // Re-probe: skip the autoplay reorder this break — let Source-tier be
                    // tested. Reset counter; if Source-tier still all ad-laden, the autoplay
                    // commit path below will set LastBreakUsedEscapeHatch=true again and the
                    // cycle resumes. If Source-tier wins, LastBreakUsedEscapeHatch clears.
                    streamInfo.FastAutoplayConsecutive = 0;
                    if (!streamInfo.LoggedFastAutoplayReprobeThisBreak) {
                        streamInfo.LoggedFastAutoplayReprobeThisBreak = true;
                        console.log('[AD DEBUG] Fast-autoplay re-probe — testing Source-tier after ' + consecutive + ' consecutive fast-autoplay breaks (channel-recovery check)');
                    }
                } else {
                    const autoplayIdx = playerTypesToTry.indexOf('autoplay');
                    if (autoplayIdx > 0) {
                        playerTypesToTry.splice(autoplayIdx, 1);
                        playerTypesToTry.unshift('autoplay');
                        if (!streamInfo.LoggedFastAutoplayThisBreak) {
                            streamInfo.LoggedFastAutoplayThisBreak = true;
                            console.log('[AD DEBUG] Fast-autoplay first-try — prior break exhausted Source-tier; probing autoplay first');
                        }
                    }
                }
            }
            // Real-time contamination reorder: on poll 2+ of a break, move types that were
            // already logged as ad-laden earlier in the same break to the end of iteration.
            // Lets untried/clean types (typically autoplay on SSAI-heavy channels like warn)
            // get tried first instead of re-checking types we already know are contaminated.
            // LoggedBackupAdsByType is populated below at the "also has ads" log site and
            // cleared at end-of-break, so this is per-break adaptive.
            if (streamInfo.LoggedBackupAdsByType && streamInfo.LoggedBackupAdsByType.size > 0) {
                const clean = [];
                const contam = [];
                for (const t of playerTypesToTry) {
                    if (streamInfo.LoggedBackupAdsByType.has(t)) contam.push(t);
                    else clean.push(t);
                }
                if (contam.length > 0 && clean.length > 0) {
                    playerTypesToTry.length = 0;
                    playerTypesToTry.push(...clean, ...contam);
                    if (!streamInfo.LoggedContamReorderThisBreak) {
                        streamInfo.LoggedContamReorderThisBreak = true;
                        console.log('[AD DEBUG] Contamination-aware reorder — trying [' + clean.join(', ') + '] before known-contaminated [' + contam.join(', ') + ']');
                    }
                }
            }
            for (let playerTypeIndex = startIndex; !backupM3u8 && playerTypeIndex < playerTypesToTry.length; playerTypeIndex++) {
                const playerType = playerTypesToTry[playerTypeIndex];
                const realPlayerType = playerType.replace('-CACHED', '');
                const failedAt = streamInfo.FailedBackupPlayerTypes.get(realPlayerType);
                // 5s (was 15s): in the CSAI-flip world a contaminated backup type can
                // recover within seconds; the 15s lockout kept us off a now-clean type far
                // too long (TTV-AB/GosuDRM v8.0.0 "reduced ad-induced stalling"). Tradeoff:
                // ~3x more retry fetches — watched via the cold/warm token-fetch log (#228).
                if (failedAt && (Date.now() - failedAt) < 5000) {
                    continue;
                }
                const isFullyCachedPlayerType = playerType != realPlayerType;
                for (let i = 0; i < 2; i++) {
                    // This caches the m3u8 if it doesn't have ads. If the already existing cache has ads it fetches a new version (second loop)
                    let isFreshM3u8 = false;
                    let encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType];
                    if (!encodingsM3u8) {
                        isFreshM3u8 = true;
                        backupColdTokenFetches++;
                        try {
                            const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, realPlayerType);
                            if (accessTokenResponse.status === 200) {
                                const accessToken = await accessTokenResponse.json();
                                // Twitch returns streamPlaybackAccessToken in two observed shapes:
                                //   { data: { streamPlaybackAccessToken: {...} } } (most player types)
                                //   { streamPlaybackAccessToken: {...} } (flatter, observed for 'embed')
                                // Accept either. Field-observed silently dropping embed backup otherwise.
                                const spat = accessToken?.data?.streamPlaybackAccessToken || accessToken?.streamPlaybackAccessToken;
                                if (!spat) {
                                    const errInfo = accessToken?.errors ? ' errors: ' + JSON.stringify(accessToken.errors).substring(0, 300) : '';
                                    console.log('[AD DEBUG] GQL response missing streamPlaybackAccessToken for ' + realPlayerType + '. Response keys: ' + JSON.stringify(Object.keys(accessToken || {})) + errInfo);
                                    streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                    streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                    if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                        streamInfo.LoggedTokenFailureStreak = true;
                                        console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                    }
                                    continue;
                                }
                                const urlInfo = new URL('https://usher.ttvnw.net/api/' + (V2API ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + streamInfo.UsherParams);
                                urlInfo.searchParams.set('sig', spat.signature);
                                urlInfo.searchParams.set('token', spat.value);
                                const encodingsM3u8Response = await realFetch(urlInfo.href);
                                if (encodingsM3u8Response.status === 200) {
                                    encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType] = await encodingsM3u8Response.text();
                                    // Reset detection diagnostic counter on success — token fetched, m3u8 fetched.
                                    streamInfo.ConsecutiveTokenFetchFailures = 0;
                                    streamInfo.LoggedTokenFailureStreak = false;
                                } else {
                                    console.log('[AD DEBUG] Usher HTTP ' + encodingsM3u8Response.status + ' for ' + realPlayerType);
                                }
                            } else {
                                let errorBody = '';
                                try { errorBody = ' — ' + (await accessTokenResponse.text()).substring(0, 200); } catch {}
                                console.log('[AD DEBUG] Access token HTTP ' + accessTokenResponse.status + ' for ' + realPlayerType + (accessTokenResponse.status === 403 ? ' (integrity: ' + (ClientIntegrityHeader ? 'present' : 'missing') + ')' : '') + errorBody);
                                streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                    streamInfo.LoggedTokenFailureStreak = true;
                                    console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                }
                            }
                        } catch (err) {
                            console.log('[AD DEBUG] Access token failed for ' + realPlayerType + ': ' + err.message);
                            streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                            streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                            if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                streamInfo.LoggedTokenFailureStreak = true;
                                console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                            }
                        }
                    }
                    if (encodingsM3u8) {
                        try {
                            const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, currentResolution);
                            if (!streamM3u8Url) continue;
                            const streamM3u8Response = await realFetch(streamM3u8Url);
                            if (streamM3u8Response.status == 200) {
                                const m3u8Text = await streamM3u8Response.text();
                                if (m3u8Text) {
                                    if (playerType == FallbackPlayerType) {
                                        fallbackM3u8 = m3u8Text;
                                    }
                                    if ((!hasAdTags(m3u8Text) && (SimulatedAdsDepth == 0 || playerTypeIndex >= SimulatedAdsDepth - 1)) || (!fallbackM3u8 && playerTypeIndex >= playerTypesToTry.length - 1)) {
                                        if ((streamInfo.ConsecutiveAllStrippedPolls || 0) >= 1 && !hasAdTags(m3u8Text)) {
                                            const prevType = streamInfo.LastCommittedBackupPlayerType;
                                            if (prevType && prevType !== playerType) {
                                                console.log('[AD DEBUG] Cycle switched to different clean type (' + playerType + ', was ' + prevType + ') during freeze — recovered without reload');
                                                // Only mark as cycle-rescued when we ACTUALLY switched player types.
                                                // Natural recovery (same type became clean) still needs the end-of-break
                                                // reload to refresh the player buffer — skipping it leaves the player
                                                // stuck with low buffer and the buffer monitor unable to recover.
                                                streamInfo.CycleRescuedThisBreak = true;
                                            } else {
                                                console.log('[AD DEBUG] Same backup type (' + playerType + ') became clean during freeze — natural recovery');
                                            }
                                        }
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        break;
                                    }
                                    if (hasAdTags(m3u8Text)) {
                                        if (!streamInfo.LoggedBackupAdsByType) streamInfo.LoggedBackupAdsByType = new Set();
                                        if (!streamInfo.LoggedBackupAdsByType.has(playerType)) {
                                            streamInfo.LoggedBackupAdsByType.add(playerType);
                                            console.log('[AD DEBUG] Backup stream (' + playerType + ') also has ads');
                                        }
                                    }
                                    if (isFullyCachedPlayerType || isDoingMinimalRequests) {
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        break;
                                    }
                                    // Cycle through all player types looking for a clean backup. Only commit
                                    // an ad-laden backup as a last resort when we've exhausted all options.
                                    // PR #89 previously committed the first ad-laden type immediately — that
                                    // caused the v58 freeze regression (issue #112) because the strip+recovery
                                    // loop would engage even when a clean alternate was available on another
                                    // player type.
                                    if (hasAdTags(m3u8Text) && playerTypeIndex >= playerTypesToTry.length - 1) {
                                        console.log('[AD DEBUG] All backup player types ad-laden — taking ' + playerType + ' as last-resort fallback (strip+recovery path will engage)');
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        break;
                                    }
                                }
                            } else {
                                console.log('[AD DEBUG] Backup stream fetch failed for ' + playerType + ' (status ' + streamM3u8Response.status + ')');
                            }
                        } catch (err) {
                            console.log('[AD DEBUG] Backup stream error for ' + playerType + ': ' + err.message);
                        }
                    }
                    streamInfo.BackupEncodingsM3U8Cache[playerType] = null;
                    if (isFreshM3u8) {
                        break;
                    }
                }
            }
            if (!backupM3u8 && fallbackM3u8) {
                // Don't fall back to a type we've already marked contaminated this break.
                // Without this guard, when all Source types go ad-laden mid-break the iteration
                // ends with no clean commit AND fallbackM3u8 still pointing at FallbackPlayerType's
                // ad-laden m3u8 — we'd silently re-commit the same contaminated site on every poll
                // (no "Blocking ads" log because ActiveBackupPlayerType unchanged), and the user
                // sees the full ad pod with no indication of failure. Better to leave backupM3u8
                // null and let the "No ad-free backup stream found" log fire so it's visible.
                if (streamInfo.LoggedBackupAdsByType && streamInfo.LoggedBackupAdsByType.has(FallbackPlayerType)) {
                    console.log('[AD DEBUG] Skipping fallback to ' + FallbackPlayerType + ' — marked contaminated this break (' + [...streamInfo.LoggedBackupAdsByType].join(', ') + ' all ad-laden)');
                } else {
                    backupPlayerType = FallbackPlayerType;
                    backupM3u8 = fallbackM3u8;
                }
            }
            // Stale-commit guard: multiple processM3U8 calls can be in flight concurrently for
            // the same streamInfo (one per m3u8 poll). If this backup search started during the
            // ad break but completed AFTER a later poll already ran the end-of-break reset
            // (IsShowingAd = false, ActiveBackupPlayerType = null), committing the backup here
            // would overwrite the cleared state and feed stale playlist data to the player,
            // causing buffer reconciliation failures and a forced reload. Check IsShowingAd
            // here to discard stale results.
            if (backupM3u8 && streamInfo.IsShowingAd) {
                textStr = backupM3u8;
                streamInfo.LastCommittedBackupPlayerType = backupPlayerType;
                if (streamInfo.ActiveBackupPlayerType != backupPlayerType) {
                    streamInfo.ActiveBackupPlayerType = backupPlayerType;
                    const sourceQualityTypes = ['embed', 'site', 'popout'];
                    // Never pin 'autoplay'. PreferLowQualityBackup keeps autoplay as the LAST
                    // entry in playerTypesToTry so the iteration-end last-resort branch can
                    // commit it when all Source types are ad-laden. Pinning autoplay would
                    // move it to position 0, which makes the last-resort branch commit a
                    // different ad-laden Source type at the new last position instead — user
                    // gets a Source-tier ad-marked backup (strip+recovery path engages,
                    // freezes likely) instead of the intended 360p clean autoplay backup.
                    if ((PinBackupPlayerType && backupPlayerType !== 'autoplay') || sourceQualityTypes.includes(backupPlayerType)) {
                        streamInfo.PinnedBackupPlayerType = backupPlayerType;
                    }
                    console.log(\`[AD DEBUG] Blocking\${(streamInfo.IsMidroll ? ' midroll ' : ' ')}ads (\${backupPlayerType}) — backup found in \${Date.now() - backupSearchStart}ms\${backupColdTokenFetches > 0 ? \` (cold cache: \${backupColdTokenFetches} token fetch\${backupColdTokenFetches > 1 ? 'es' : ''})\` : ' (warm cache)'}\`);
                    if (streamInfo.EscapeHatchFired) {
                        const qualityTier = backupPlayerType === 'autoplay' ? '360p' : 'Source';
                        console.log('[AD DEBUG] Post-escape backup: ' + backupPlayerType + ' (' + qualityTier + ') — recovered from sticky-path freeze');
                    } else if (backupPlayerType === 'autoplay' && PreferLowQualityBackup) {
                        const sourceTried = streamInfo.LoggedBackupAdsByType?.size || 0;
                        if (sourceTried === 0) {
                            console.log('[AD DEBUG] Autoplay backup committed — 360p pinned from prior break (PreferLowQualityBackup)');
                            // Fast-autoplay won without testing Source-tier — increment re-probe counter
                            streamInfo.FastAutoplayConsecutive = (streamInfo.FastAutoplayConsecutive || 0) + 1;
                        } else {
                            console.log('[AD DEBUG] Autoplay backup committed — 360p fallback after ' + sourceTried + ' Source type(s) ad-laden (PreferLowQualityBackup)');
                        }
                        // FastAutoplayFirstTry: only flag the channel as SSAI-uniform when 4 Source
                        // types were probed and all contaminated. The "0 sourceTried" case (pinned
                        // from prior break) doesn't add new information.
                        if (FastAutoplayFirstTry && sourceTried >= 4) {
                            streamInfo.LastBreakUsedEscapeHatch = true;
                            // Full probe just ran — reset re-probe counter (we just tested Source-tier)
                            streamInfo.FastAutoplayConsecutive = 0;
                        }
                    } else if (FastAutoplayFirstTry && backupPlayerType !== 'autoplay') {
                        // Source-tier type committed cleanly — channel recovered. Reset the
                        // SSAI-uniform signal so next break does normal iteration. Also reset
                        // the re-probe counter since we just got a Source-tier win.
                        streamInfo.LastBreakUsedEscapeHatch = false;
                        streamInfo.FastAutoplayConsecutive = 0;
                    }
                }
            } else if (backupM3u8 && !streamInfo.IsShowingAd) {
                console.log('[AD DEBUG] Discarded stale backup commit (' + backupPlayerType + ', ' + (Date.now() - backupSearchStart) + 'ms) — break ended during search');
            } else {
                console.log('[AD DEBUG] No ad-free backup stream found — ads may leak. Tried: ' + playerTypesToTry.slice(startIndex).join(', '));
            }
            // TODO: Improve hevc stripping. It should always strip when there is a codec mismatch (both ways)
            const stripEnhanced = isEnhanced && streamInfo.ModifiedM3U8;
            if (IsAdStrippingEnabled || stripEnhanced) {
                textStr = stripAdSegments(textStr, stripEnhanced, streamInfo);
            } else if (!backupM3u8) {
                console.log('[AD DEBUG] Ad stripping disabled and no backup — ads WILL show');
            }
            // Log reload outcome on the poll after early reload triggered
            if (streamInfo.EarlyReloadAwaitingResult) {
                streamInfo.EarlyReloadAwaitingResult = false;
                if (textStr.includes(',live') && streamInfo.IsStrippingAdSegments) {
                    console.log('[AD DEBUG] Early reload result: partial — some live segments returned');
                } else if (!streamInfo.IsStrippingAdSegments) {
                    console.log('[AD DEBUG] Early reload result: clean — freeze ended');
                    // Reset trigger flag so subsequent freezes within the same pod can re-fire (bounded by EarlyReloadCount/PodLength)
                    streamInfo.EarlyReloadTriggered = false;
                } else {
                    console.log('[AD DEBUG] Early reload result: still ads — continuing recovery loop');
                    streamInfo.EarlyReloadTriggered = false;
                }
            }
            // Early reload during prolonged freeze: if we've been looping recovery segments
            // for N+ polls (~Nx2s), trigger a reload to attempt fresh content. Bounded to one
            // reload per ad in the pod (e.g. 2-ad pod = up to 2 early reloads).
            const recoveryThin = (streamInfo.RecoverySegments?.length || 0) < 3;
            const maxEarlyReloads = recoveryThin ? Math.max(2, streamInfo.PodLength || 1) : Math.max(1, streamInfo.PodLength || 1);
            const effectiveThreshold = recoveryThin ? 1 : EarlyReloadPollThreshold;
            if (EarlyReloadPollThreshold > 0 && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= effectiveThreshold && !streamInfo.EarlyReloadTriggered && (streamInfo.EarlyReloadCount || 0) < maxEarlyReloads) {
                streamInfo.EarlyReloadTriggered = true;
                streamInfo.EarlyReloadAwaitingResult = true;
                streamInfo.EarlyReloadCount = (streamInfo.EarlyReloadCount || 0) + 1;
                streamInfo.EarlyReloadAtPoll = streamInfo.TotalAllStrippedPolls || streamInfo.ConsecutiveAllStrippedPolls;
                const reason = recoveryThin ? ' (thin recovery cache: ' + (streamInfo.RecoverySegments?.length || 0) + ' segments)' : '';
                console.log('[AD DEBUG] Early reload triggered — ' + streamInfo.ConsecutiveAllStrippedPolls + ' consecutive all-stripped polls' + reason + ' [' + streamInfo.EarlyReloadCount + '/' + maxEarlyReloads + ']');
                postMessage({ key: 'ReloadPlayer', kind: 'early' });
            }
        } else if (streamInfo.IsShowingAd) {
            // Mark first candidate-end timestamp on the first clean poll seen this break,
            // so the slow-path max-wait gate below can fire even if subsequent polls bounce
            // back to ad-marked. The bounce-tolerant haveAdTags reset keeps this alive
            // across short flips. Mirrors TTV-AB v6.6.7 #1.
            if (!streamInfo.PendingAdEndAt) {
                streamInfo.PendingAdEndAt = Date.now();
            }
            streamInfo.CleanPlaylistCount++;
            // Check if the current playlist has live segments — if not, backup stream is dead
            const hasLiveSegments = textStr.includes(',live');
            // Independent slow-path max-wait escalation — ends the visible ad cycle even when
            // marker bouncing keeps CleanPlaylistCount below threshold. Without this, the player
            // could be wedged on backup indefinitely on channels where Twitch flips markers
            // in/out faster than 3 consecutive clean polls can land. Mirrors TTV-AB v6.6.7 #4
            // ("Decoupled Slow-Path Recovery from Clean-Count").
            const adEndMaxWaitMs = 12000;
            const elapsedSinceCandidate = Date.now() - streamInfo.PendingAdEndAt;
            const slowPathReady = streamInfo.PendingAdEndAt > 0 && elapsedSinceCandidate >= adEndMaxWaitMs;
            // Require 3 consecutive clean polls before declaring ad-end. Previously only 1
            // when NumStrippedAdSegments === 0 (CSAI-only / backup-swap path) and 2 otherwise,
            // which let brief clean windows during ongoing breaks flip IsShowingAd false
            // prematurely on SSAI-uniform channels. TTV-AB hit the same false-positive at 2
            // probes and bumped to 3 in v6.6.7 ("Ad-End Re-Entry Stability") — Twitch can
            // serve a clean playlist mid-break before re-injecting markers, and 2 polls
            // (~4s) wasn't always enough to ride out the bounce.
            if (streamInfo.CleanPlaylistCount >= 3 || !hasLiveSegments || slowPathReady) {
                if (slowPathReady && streamInfo.CleanPlaylistCount < 3) {
                    console.log('[AD DEBUG] Slow-path ad-end escalation — ' + (streamInfo.AdEndBounceCount || 0) + ' marker bounces, ' + (elapsedSinceCandidate / 1000).toFixed(1) + 's since first clean poll');
                }
                if (!hasLiveSegments) {
                    console.log('[AD DEBUG] Backup stream has no live segments — forcing immediate reload');
                }
                const adBreakDurationSec = streamInfo.AdBreakStartedAt ? ((Date.now() - streamInfo.AdBreakStartedAt) / 1000).toFixed(1) : '?';
                console.log('[AD DEBUG] Finished blocking ads — stripped ' + streamInfo.NumStrippedAdSegments + ' ad segments, duration: ' + adBreakDurationSec + 's');
                if (streamInfo.TotalAllStrippedPolls > 0) {
                    const reloadInfo = streamInfo.EarlyReloadAtPoll ? ', early reload at poll ' + streamInfo.EarlyReloadAtPoll : '';
                    const wallClockFreeze = streamInfo.FreezeStartedAt ? ((Date.now() - streamInfo.FreezeStartedAt) / 1000).toFixed(1) + 's wall-clock' : 'unknown';
                    console.log('[AD DEBUG] Ad break stats: ' + streamInfo.TotalAllStrippedPolls + ' all-stripped polls, freeze duration: ' + wallClockFreeze + reloadInfo);
                }
                const hadStrippedSegments = streamInfo.NumStrippedAdSegments > 0;
                // Only count toward false-positive guard if the m3u8 lacked high-confidence ad markers.
                // Confirmed ads (with X-TV-TWITCH-AD-AD-SESSION-ID etc.) that produce 0 strips are real ads
                // we successfully avoided via clean backup — not false positives.
                if (!hadStrippedSegments && !streamInfo.HasConfirmedAdAttrs) {
                    streamInfo.ConsecutiveZeroStripBreaks++;
                    if (streamInfo.ConsecutiveZeroStripBreaks >= 3) {
                        console.log('[AD DEBUG] Warning: ' + streamInfo.ConsecutiveZeroStripBreaks + ' consecutive unconfirmed ad breaks with 0 segments stripped — possible false positive from ad signifiers');
                    }
                } else if (hadStrippedSegments || streamInfo.HasConfirmedAdAttrs) {
                    // Reset is symmetric with the increment guard above — any positive "break
                    // was handled cleanly" signal resets the false-positive history. Previously
                    // only stripped>0 reset the counter, which let stale suspicious history
                    // bleed across legitimately-handled backup-swap breaks (0 stripped + real
                    // ad attrs) and trigger the warning on partially-stale state.
                    streamInfo.ConsecutiveZeroStripBreaks = 0;
                }
                streamInfo.IsShowingAd = false;
                streamInfo.IsStrippingAdSegments = false;
                streamInfo.NumStrippedAdSegments = 0;
                streamInfo.ActiveBackupPlayerType = null;
                streamInfo.RequestedAds?.clear?.();
                streamInfo.SpoofedAdIds?.clear?.();// New break = fresh ad-spoof dedup set
                streamInfo.FailedBackupPlayerTypes?.clear?.();
                if (streamInfo.LoggedBackupAdsByType) streamInfo.LoggedBackupAdsByType.clear();
                streamInfo.LoggedContamReorderThisBreak = false;
                streamInfo.CleanPlaylistCount = 0;
                streamInfo.PendingAdEndAt = 0;
                streamInfo.AdEndBounceCount = 0;
                streamInfo.ConsecutiveAllStrippedPolls = 0;
                streamInfo.EarlyReloadTriggered = false;
                streamInfo.EarlyReloadAwaitingResult = false;
                streamInfo.EarlyReloadAtPoll = 0;
                streamInfo.TotalAllStrippedPolls = 0;
                streamInfo.CsaiOnlyThisBreak = false;
                streamInfo.EscapeHatchFired = false;
                streamInfo.HasLoggedAdAttributes = false;
                streamInfo.HasLoggedUnknownSignifiers = false;
                streamInfo.LoggedFastAutoplayThisBreak = false;
                streamInfo.LoggedFastAutoplayReprobeThisBreak = false;
                // CSAI-only ad break: no segments were stripped — skip reload entirely.
                if (!hadStrippedSegments) {
                    console.log('[AD DEBUG] CSAI-only ad break (stripped 0) — clearing backup without player action');
                    const reyohohoKeepPlaying = self.ReyohohoSkipBreakReload === true && self.ReyohohoSequencerEnabled !== false
                        && !streamInfo.IsUsingModifiedM3U8 && !!streamInfo.LastCommittedBackupPlayerType && streamInfo.LastCommittedBackupPlayerType !== 'autoplay';
                    if (reyohohoKeepPlaying) console.log('[ReYohoho] end-of-break reload skipped (experiment): the sequencer marks the switch back from ' + streamInfo.LastCommittedBackupPlayerType);
                    streamInfo.IsUsingModifiedM3U8 = false;
                    // Exception: if ANY backup was committed during this break (escape hatch
                    // or cycle rescue that didn't meet cycleRescuedCleanly criteria), the
                    // MediaSource buffer has accumulated mixed-source segments (backup-fetched
                    // via alternate player-type access token + native-fetched). Mixing can
                    // cause audio/video track timestamps to diverge, and without a reload the
                    // drift compounds across subsequent escape-hatch breaks. Force a hard reload
                    // to flush the MediaSource buffer + refresh the access token.
                    // For autoplay (360p) specifically, the reload also restores Source
                    // quality (autoplay-scoped token only serves 360p variant ladder).
                    if (streamInfo.LastCommittedBackupPlayerType && !reyohohoKeepPlaying) {
                        const isAutoplay = streamInfo.LastCommittedBackupPlayerType === 'autoplay';
                        const reason = isAutoplay ? 'autoplay (360p) — restoring Source quality' : streamInfo.LastCommittedBackupPlayerType + ' — flushing MediaSource to prevent A/V desync accumulation';
                        console.log('[AD DEBUG] End-of-break reload: ' + reason);
                        streamInfo.LastPlayerReload = Date.now();
                        if (!streamInfo.ReloadTimestamps) streamInfo.ReloadTimestamps = [];
                        streamInfo.ReloadTimestamps.push(Date.now());
                        postMessage({ key: 'ReloadPlayer', kind: 'early' });
                    }
                } else {
                // Auto-escalate cooldown: if 3+ reloads in last 5 min, triple the cooldown
                if (!streamInfo.ReloadTimestamps) streamInfo.ReloadTimestamps = [];
                streamInfo.ReloadTimestamps = streamInfo.ReloadTimestamps.filter(t => Date.now() - t < 300000);
                const recentReloads = streamInfo.ReloadTimestamps.filter(t => Date.now() - t < 300000).length;
                const effectiveCooldown = recentReloads >= 3 ? ReloadCooldownSeconds * 3 : ReloadCooldownSeconds;
                const tooSoonSinceLastReload = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < (effectiveCooldown * 1000);
                // Skip end-of-break reload when cycle rescue handled the break cleanly:
                // a freeze of ≤2 polls (~4s) was resolved by switching to a clean backup,
                // and no early reload was needed. The player is on a healthy backup stream
                // — reloading just to return to the canonical player type causes an unnecessary
                // ~1-2s loading circle.
                const cycleRescuedCleanly = streamInfo.CycleRescuedThisBreak &&
                    (streamInfo.TotalAllStrippedPolls || 0) <= 2 &&
                    (streamInfo.EarlyReloadCount || 0) === 0;
                if (cycleRescuedCleanly) {
                    console.log('[AD DEBUG] Cycle rescue handled the break cleanly — skipping end-of-break reload');
                }
                // Post-ad reload bypasses cooldown: it's a buffer flush tied to natural break
                // end, not a cascade-risk retry. The ad break cycle itself rate-limits this
                // path (once per break). Cooldown still gates buffer-monitor and other
                // cascade-risk paths that can fire repeatedly in-break.
                const shouldReload = streamInfo.IsUsingModifiedM3U8 || (ReloadPlayerAfterAd && hadStrippedSegments && !cycleRescuedCleanly);
                if (shouldReload) {
                    streamInfo.ReloadTimestamps.push(Date.now());
                    streamInfo.IsUsingModifiedM3U8 = false;
                    streamInfo.LastPlayerReload = Date.now();
                    // Hard reload when buffer may be dirty from strip or m3u8 modification —
                    // soft reload preserves the existing MediaSource buffer, and any
                    // timestamp weirdness from strip/BLANK_MP4/recovery injection persists
                    // across it, causing audio/video desync over time.
                    // Issue #129 mode D: when the break stripped NO segments (BackupSwapFirst CSAI swap),
                    // nothing was injected into the MediaSource, so the hard-reload flush is unnecessary and
                    // just pays the desktop black-screen + play-icon teardown — use a soft reload ('post-ad')
                    // there. Strip breaks stay hard ('early'). doTwitchPlayerTask maps 'post-ad' → soft.
                    const reloadKind = (SoftReloadNoStrip && !hadStrippedSegments) ? 'post-ad' : 'early';
                    postMessage({
                        key: 'ReloadPlayer',
                        kind: reloadKind
                    });
                } else {
                    if (tooSoonSinceLastReload) {
                        console.log('[AD DEBUG] Skipping reload — last reload was ' + ((Date.now() - streamInfo.LastPlayerReload) / 1000).toFixed(0) + 's ago (cooldown: ' + effectiveCooldown + 's' + (recentReloads >= 3 ? ', auto-escalated from ' + recentReloads + ' reloads in 5min' : '') + ')');
                    }
                    postMessage({
                        key: 'PauseResumePlayer'
                    });
                }
                }// end else (non-CSAI path)
            }
        }
        postMessage({
            key: 'UpdateAdBlockBanner',
            isMidroll: streamInfo.IsMidroll,
            hasAds: streamInfo.IsShowingAd,
            isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
            numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
            activeBackupPlayerType: streamInfo.ActiveBackupPlayerType
        });
        return textStr;
    }
    function parseAttributes(str) {
        if (!str) return {};
        // Normalize: always pass only attribute section
        if (str.charCodeAt(0) === 35) { // '#'
            const idx = str.indexOf(':');
            if (idx !== -1) str = str.slice(idx + 1);
        }
        return Object.fromEntries(
            str.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
            .filter(Boolean)
            .map(x => {
                const idx = x.indexOf('=');
                const key = x.substring(0, idx);
                const value = x.substring(idx + 1);
                const num = Number(value);
                return [key, Number.isNaN(num) ? value.startsWith('"') ? JSON.parse(value) : value : num];
            }));
    }
    // Request a playback access token from Twitch GQL using the given player type
    function getAccessToken(channelName, playerType) {
        const body = {
            operationName: 'PlaybackAccessToken',
            variables: {
                isLive: true,
                login: channelName,
                isVod: false,
                vodID: "",
                playerType: playerType,
                platform: playerType == 'autoplay' ? 'android' : 'web'
            },
            extensions: {
                persistedQuery: {
                    version:1,
                    sha256Hash:"ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9"
                }
            }
        };
        return gqlRequest(body);
    }
    // Send a GQL request to Twitch via the main thread (workers can't make credentialed requests)
    function gqlRequest(body) {
        if (!GQLDeviceID) {
            GQLDeviceID = '';
            const dcharacters = 'abcdefghijklmnopqrstuvwxyz0123456789';
            const dcharactersLength = dcharacters.length;
            for (let i = 0; i < 32; i++) {
                GQLDeviceID += dcharacters.charAt(Math.floor(Math.random() * dcharactersLength));
            }
        }
        let headers = {
            'Client-ID': ClientID,
            'X-Device-Id': GQLDeviceID,
            'Authorization': AuthorizationHeader,
            ...(ClientIntegrityHeader && {'Client-Integrity': ClientIntegrityHeader}),
            ...(ClientVersion && {'Client-Version': ClientVersion}),
            ...(ClientSession && {'Client-Session-Id': ClientSession})
        };
        return new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).substring(2, 15);
            const fetchRequest = {
                id: requestId,
                url: 'https://gql.twitch.tv/gql',
                options: {
                    method: 'POST',
                    body: JSON.stringify(body),
                    headers
                }
            };
            const timeoutId = setTimeout(() => {
                if (pendingFetchRequests.has(requestId)) {
                    pendingFetchRequests.delete(requestId);
                    reject(new Error('FetchRequest timed out'));
                }
            }, 15000);
            pendingFetchRequests.set(requestId, {
                resolve,
                reject,
                timeoutId
            });
            postMessage({
                key: 'FetchRequest',
                value: fetchRequest
            });
        });
    }
    let playerForMonitoringBuffering = null;
    let driftCatchUpInterval = null;
    let driftCatchUpTimeout = null;
    function startDriftCorrection(videoElement) {
        if (DriftCorrectionRate <= 1) return;
        if (driftCatchUpInterval) { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
        if (driftCatchUpTimeout) { clearTimeout(driftCatchUpTimeout); driftCatchUpTimeout = null; }
        videoElement.playbackRate = DriftCorrectionRate;
        console.log('[AD DEBUG] Drift correction: catching up at ' + DriftCorrectionRate + 'x');
        driftCatchUpInterval = setInterval(() => {
            try {
                const vid = getPlayerVideoElement();
                if (vid && vid.buffered.length > 0) {
                    if (vid.buffered.end(vid.buffered.length - 1) - vid.currentTime <= 1) {
                        vid.playbackRate = 1.0;
                        console.log('[AD DEBUG] Drift correction complete — resumed normal playback speed');
                        clearInterval(driftCatchUpInterval); driftCatchUpInterval = null;
                        if (driftCatchUpTimeout) { clearTimeout(driftCatchUpTimeout); driftCatchUpTimeout = null; }
                    }
                }
            } catch { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
        }, 500);
        driftCatchUpTimeout = setTimeout(() => {
            try { videoElement.playbackRate = 1.0; } catch {}
            if (driftCatchUpInterval) { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
            driftCatchUpTimeout = null;
        }, 30000);
    }
    const playerBufferState = {
        channelName: null,
        hasStreamStarted: false,
        position: 0,
        bufferedPosition: 0,
        bufferDuration: 0,
        numSame: 0,
        fixAttempts: 0,
        lastFixTime: 0,
        isLive: true,
        lastBackupSwitchAt: 0,
        lastReloadAt: 0,
        recoveryReloadUsed: false,
        userPauseIntent: false,
        loggedPauseIntent: false,
        weJustPaused: 0,
        inAdBreak: false,
        vaftEverUnmuted: false
    };
    // Poll the player state to detect and fix buffering caused by ad stream switching
    function monitorPlayerBuffering() {
        // Fresh player lookup every tick (avoids stale ref when Twitch restarts its own player)
        playerForMonitoringBuffering = null;
        {
            const playerAndState = getPlayerAndState();
            if (playerAndState && playerAndState.player && playerAndState.state) {
                playerForMonitoringBuffering = {
                    player: playerAndState.player,
                    state: playerAndState.state
                };
                const video = playerAndState.player.getHTMLVideoElement?.();
                if (video && !video.__tasIntentHooked) {
                    video.__tasIntentHooked = true;
                    video.addEventListener('pause', () => {
                        if ((!playerBufferState.weJustPaused || (Date.now() - playerBufferState.weJustPaused) > 2000) && !window.__reyohohoPlayerRecovery?.isProgrammaticPause?.(video)) {
                            playerBufferState.userPauseIntent = true;
                        }
                    });
                    video.addEventListener('play', () => {
                        playerBufferState.userPauseIntent = false;
                        playerBufferState.loggedPauseIntent = false;
                    });
                }
            }
        }
        if (playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const state = playerForMonitoringBuffering.state;
                if (!player.core) {
                    playerForMonitoringBuffering = null;
                } else if (state.props?.content?.type === 'live' && !player.isPaused() && !player.getHTMLVideoElement()?.ended && (player.getHTMLVideoElement()?.readyState ?? 0) >= 1 && playerBufferState.lastFixTime <= Date.now() - PlayerBufferingMinRepeatDelay && !isActivelyStrippingAds && !playerBufferState.inAdBreak && (!playerBufferState.lastReloadAt || Date.now() - playerBufferState.lastReloadAt >= 15000) && (!playerBufferState.lastBackupSwitchAt || Date.now() - playerBufferState.lastBackupSwitchAt >= 10000)) {
                    const m3u8Url = player.core?.state?.path;
                    if (m3u8Url) {
                      const lastSlash = m3u8Url.lastIndexOf('/');
                      const queryStart = m3u8Url.indexOf('?', lastSlash);
                      const fileName = m3u8Url.substring(lastSlash + 1, queryStart !== -1 ? queryStart : undefined);
                      if (fileName?.endsWith('.m3u8')) {
                          const channelName = fileName.slice(0, -5);
                          if (playerBufferState.channelName != channelName) {
                              playerBufferState.channelName = channelName;
                              playerBufferState.hasStreamStarted = false;
                              playerBufferState.numSame = 0;
                              playerBufferState.fixAttempts = 0;
                              playerBufferState.recoveryReloadUsed = false;
                              playerBufferState.userPauseIntent = false;
                              playerBufferState.loggedPauseIntent = false;
                          }
                      }
                    }
                    if (player.getState() === 'Playing') {
                        playerBufferState.hasStreamStarted = true;
                    }
                    const position = player.core?.state?.position;
                    const bufferedPosition = player.core?.state?.bufferedPosition;
                    const bufferDuration = player.getBufferDuration();
                    // video.currentTime is the source of truth for actual playback progress —
                    // player.core.state.position updates in batches on reload-heavy channels
                    // (see PR #183 commit msg), so it can appear frozen for ~12s even while
                    // the video element is advancing smoothly. Used in the stall trigger below
                    // alongside state.position so a real stall (BOTH frozen) is required to
                    // fire, not just a batch-update lull in state.position.
                    const videoEl = player.getHTMLVideoElement?.();
                    const videoCurrentTime = videoEl?.currentTime;
                    if (position !== undefined && bufferedPosition !== undefined) {
                        // NOTE: This could be improved. It currently lets the player fully eat the full buffer before it triggers pause/play
                        // Skip the buffer-stall check entirely while the <video> element isn't actively
                        // trying to play. Two states this catches:
                        //   readyState < 2 (HAVE_CURRENT_DATA) — MSE init / seek in flight / fresh post-
                        //     reload load. currentTime and state.position are both genuinely 0 here, but
                        //     it's an initialization state, not a stall — escalating would loop reloads.
                        //   videoEl.paused === true — the outer block already gates on
                        //     player.isPaused()===false, but the IVS player wrapper and the underlying
                        //     <video>.paused can disagree briefly during reload teardown / autoplay-policy
                        //     mute toggles. When <video>.paused is true the player isn't trying to play
                        //     so "stalled" is the wrong word.
                        // Hold counters (don't increment, don't reset): a real stall sequence interrupted
                        // by a brief init dip resumes counting on the next active poll.
                        const playerNotActivelyPlaying = videoEl && (videoEl.readyState < 2 || videoEl.paused);
                        // FFZ's audio compressor wraps player.load() and creates a fresh <video>
                        // element on every load (src/sites/shared/player.jsx replaceVideoElement).
                        // Twitch's playback-monitor then snaps the new element to "buffered region
                        // 0.04xxx" while the buffer rebuilds. During that brief ramp-up window,
                        // currentTime plateaus and state.position is also at its post-reload reset
                        // — exactly the positionFrozen pattern. Detect the swap by element identity
                        // and treat it like a fresh reload (clear counters, set the recovery flag
                        // so the next active poll grants grace).
                        if (videoEl && playerBufferState.videoElement && playerBufferState.videoElement !== videoEl) {
                            playerBufferState.numSame = 0;
                            playerBufferState.fixAttempts = 0;
                            playerBufferState.recoveryReloadUsed = false;
                        }
                        playerBufferState.videoElement = videoEl;
                        // Stall trigger: position-frozen check now requires BOTH state.position
                        // AND video.currentTime unchanged. If currentTime is advancing the player
                        // is playing fine and we should not "fix" anything — the false-fires
                        // were causing user-visible 8s-cadence abrupts on low-latency / post-
                        // quality-change states.
                        const positionFrozen = (playerBufferState.position == position) &&
                            (playerBufferState.videoCurrentTime === undefined || playerBufferState.videoCurrentTime === videoCurrentTime);
                        if (playerNotActivelyPlaying) {
                            // Skip — neither increment nor reset, just hold state.
                        } else if (playerBufferState.hasStreamStarted &&
                            (!PlayerBufferingPrerollCheckEnabled || position > PlayerBufferingPrerollCheckOffset) &&
                            // Tighten to AND: a real stall is BOTH frozen position AND a draining buffer.
                            // Field reports on Firefox at live edge showed the OR form firing during normal
                            // thin-buffer breathing (~1-2s buffered, currentTime briefly idle waiting on a
                            // segment fetch) — pause/play would then knock the player back to readyState=1
                            // and currentTime=0, snowballing into a self-reinforcing reload cascade. With
                            // AND, real stalls (frozen + buffer drained below DangerZone) still fire on the
                            // same poll cadence; healthy thin-buffer feeds no longer trip it.
                            // ReYohoho: 0.1s threshold — live-edge breathing at 0.3-0.5s is normal; pause/play
                            // there triggers Twitch PAUSE_ADS and leaves the player stuck at t=0.
                            // Also require readyState < 3: a HAVE_FUTURE_DATA+ element still has decodable
                            // frames, so the frozen position is a transient live-edge lull, not a real stall.
                            // Field log: pause/play fired at readyState=4 / bufferDuration=0.085 and tore the
                            // IVS player down to t=0, cascading into repeated watchdog hard reloads.
                            (positionFrozen && bufferDuration < 0.1 && (videoEl?.readyState ?? 0) < 3)  &&
                            playerBufferState.bufferedPosition == bufferedPosition &&
                            playerBufferState.bufferDuration >= bufferDuration &&
                            (position != 0 || bufferedPosition != 0 || bufferDuration != 0)
                        ) {
                            playerBufferState.numSame++;
                            if (playerBufferState.numSame == PlayerBufferingSameStateCount) {
                                playerBufferState.fixAttempts++;
                                // Cap: at most ONE reload per recovery window. After reloading once,
                                // stay on pause/play until playback recovers. Prevents reload cascades.
                                const wouldEscalate = playerBufferState.fixAttempts >= 3;
                                const escalateToReload = wouldEscalate && (DisableReloadCap || !playerBufferState.recoveryReloadUsed);
                                const reloadCapNote = wouldEscalate && !escalateToReload ? ' (reload cap reached, pause/play only — set twitchAdSolutions_disableReloadCap=true to bypass)' : (escalateToReload ? ' (escalating to reload)' : '');
                                console.log('Attempt to fix buffering position:' + playerBufferState.position + ' bufferedPosition:' + playerBufferState.bufferedPosition + ' bufferDuration:' + playerBufferState.bufferDuration + reloadCapNote);
                                // Seek past buffer gap instead of stalling + drift to recover
                                const video = player.getHTMLVideoElement?.();
                                if (video && video.buffered.length > 1) {
                                    for (let bi = 0; bi < video.buffered.length; bi++) {
                                        if (video.buffered.start(bi) > video.currentTime + 0.5) {
                                            console.log('[AD DEBUG] Seeking past ' + (video.buffered.start(bi) - video.currentTime).toFixed(1) + 's buffer gap');
                                            video.currentTime = video.buffered.start(bi);
                                            startDriftCorrection(video);
                                            break;
                                        }
                                    }
                                }
                                if (video) {
                                    console.log('[AD DEBUG] Video state: readyState=' + video.readyState + ' networkState=' + video.networkState + ' buffered=' + (video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1).toFixed(1) : 0) + ' currentTime=' + video.currentTime.toFixed(1) + ' paused=' + video.paused);
                                }
                                const isPausePlay = escalateToReload ? false : !PlayerBufferingDoPlayerReload;
                                const isReload = escalateToReload ? true : PlayerBufferingDoPlayerReload;
                                doTwitchPlayerTask(isPausePlay, isReload);
                                playerBufferState.lastFixTime = Date.now();
                                playerBufferState.numSame = 0;
                                if (escalateToReload) {
                                    playerBufferState.fixAttempts = 0;
                                    playerBufferState.recoveryReloadUsed = true;
                                }
                            }
                        } else {
                            playerBufferState.numSame = 0;
                            playerBufferState.fixAttempts = 0;
                            playerBufferState.recoveryReloadUsed = false;
                        }
                        // Detect position jump (native gap recovery) — drift to catch up.
                        // Skip during ad breaks and 10s after: backup stream switching causes buffer gaps that trigger false jumps.
                        // Rate-limit to once per 30s: field-observed on warn that Twitch's player.core.state.position
                        // jumps ~60s every ~12s on reload-heavy channels (likely batch updates from m3u8 manifest
                        // refreshes / program-date-time sync points, not real drift). Our 1.1x videoElement.playbackRate
                        // doesn't affect state.position anyway, so re-firing every 12s is useless log spam — the catch-up
                        // operates on currentTime which is already at live edge. Rate-limit collapses the spam to a
                        // single drift attempt per 30s window, leaving real-drift paths (buffer-gap seek, post-reload)
                        // unaffected since they call startDriftCorrection() directly without going through this detector.
                        if (playerBufferState.position > 0 && position - playerBufferState.position > 5 && !playerBufferState.inAdBreak && (!playerBufferState.lastBackupSwitchAt || Date.now() - playerBufferState.lastBackupSwitchAt >= 10000) && (!playerBufferState.lastDriftStartedAt || Date.now() - playerBufferState.lastDriftStartedAt >= 30000)) {
                            console.log('[AD DEBUG] Position jumped ' + (position - playerBufferState.position).toFixed(1) + 's — starting drift correction');
                            startDriftCorrection(player.getHTMLVideoElement?.());
                            playerBufferState.lastDriftStartedAt = Date.now();
                        }
                        playerBufferState.position = position;
                        playerBufferState.videoCurrentTime = videoCurrentTime;
                        playerBufferState.bufferedPosition = bufferedPosition;
                        playerBufferState.bufferDuration = bufferDuration;
                    } else {
                        playerBufferState.numSame = 0;
                    }
                }
            } catch (err) {
                console.error('error when monitoring player for buffering: ' + err);
                playerForMonitoringBuffering = null;
            }
        }
        // Post-break video-wedge recovery (mirrors GosuDRM/TTV-AB _checkPostBreakWedge, v12.0.0):
        // the "frozen video with running audio after an ad break" case (often after switching tabs and
        // coming back). The playhead keeps ADVANCING (audio clock alive) but the decoder stops emitting
        // frames — so a currentTime-based freeze check is structurally blind to it. Detect it directly by
        // decoded-frame count: arm a watch on the ad→no-ad edge, then flag ticks where currentTime advanced
        // but getVideoPlaybackQuality().totalVideoFrames did not. Escalate pause/play, then hard reload.
        // twitchAdSolutions_disablePostBreakWedge=true to disable.
        {
            const wedgeInAd = !!playerBufferState.inAdBreak;
            // Arm on the break-end edge (was in ad, now not) — start a bounded ~40-tick watch window.
            if (playerBufferState.wedgePrevInAdBreak && !wedgeInAd) {
                playerBufferState.wedgeEvalsRemaining = 40;
                playerBufferState.wedgeLastTime = -1;
                playerBufferState.wedgeLastFrames = -1;
                playerBufferState.wedgeEvidence = 0;
                playerBufferState.wedgeHealthy = 0;
                playerBufferState.wedgeActions = 0;
            }
            playerBufferState.wedgePrevInAdBreak = wedgeInAd;
            if (!DisablePostBreakWedge && !wedgeInAd && (playerBufferState.wedgeEvalsRemaining || 0) > 0
                && !playerBufferState.userPauseIntent && playerForMonitoringBuffering
                && playerForMonitoringBuffering.state?.props?.content?.type === 'live') {
                try {
                    const wv = playerForMonitoringBuffering.player?.getHTMLVideoElement?.();
                    // Only evaluable when the element is actively presenting: playing, has a video track,
                    // decoded metadata, and exposes the playback-quality API. Otherwise wait (don't burn budget).
                    if (wv && !wv.ended && !wv.paused && wv.videoWidth > 0 && (wv.readyState ?? 0) >= 2
                        && typeof wv.getVideoPlaybackQuality === 'function') {
                        let totalFrames = -1;
                        try { totalFrames = Number(wv.getVideoPlaybackQuality()?.totalVideoFrames); } catch {}
                        if (Number.isFinite(totalFrames) && totalFrames >= 0) {
                            const t = wv.currentTime || 0;
                            const prevT = playerBufferState.wedgeLastTime;
                            const prevF = playerBufferState.wedgeLastFrames;
                            playerBufferState.wedgeLastTime = t;
                            playerBufferState.wedgeLastFrames = totalFrames;
                            // Need a baseline AND real playhead advance (a frozen playhead is a different case —
                            // here we specifically want time-moving-but-frames-flat).
                            if (prevT >= 0 && prevF >= 0 && t > prevT + 0.3) {
                                playerBufferState.wedgeEvalsRemaining--;
                                const framesDelta = totalFrames - prevF;
                                if (framesDelta < 0) {
                                    // Frame counter went backwards → media element was re-instantiated (a
                                    // reload). Rebaselined above; don't count this boundary as evidence.
                                    playerBufferState.wedgeEvidence = 0;
                                    playerBufferState.wedgeHealthy = 0;
                                } else if (framesDelta >= 5) {
                                    // Decoder healthy — producing frames. Disarm after a few healthy ticks.
                                    playerBufferState.wedgeEvidence = 0;
                                    playerBufferState.wedgeHealthy = (playerBufferState.wedgeHealthy || 0) + 1;
                                    if (playerBufferState.wedgeHealthy >= 3) playerBufferState.wedgeEvalsRemaining = 0;
                                } else if (framesDelta <= 1) {
                                    // Wedge evidence — playhead advanced but ~no new frames.
                                    playerBufferState.wedgeHealthy = 0;
                                    playerBufferState.wedgeEvidence = (playerBufferState.wedgeEvidence || 0) + 1;
                                    if (playerBufferState.wedgeEvidence >= 6) {
                                        playerBufferState.wedgeEvidence = 0;
                                        playerBufferState.wedgeActions = (playerBufferState.wedgeActions || 0) + 1;
                                        const wedgeReload = playerBufferState.wedgeActions >= 2;// nudge first, reload if it recurs
                                        const recentReload = playerBufferState.lastReloadAt && (Date.now() - playerBufferState.lastReloadAt) < 15000;
                                        console.log('[AD DEBUG] Post-break video wedge — playhead advancing at ' + t.toFixed(1) + 's but only ' + Math.max(0, framesDelta) + ' decoded frame(s) over ' + (t - prevT).toFixed(1) + 's (audio-alive/video-frozen after break) — ' + (wedgeReload ? 'hard reload' : 'pause/play nudge') + ' (mirrors TTV-AB v12.0.0)');
                                        if (wedgeReload) {
                                            playerBufferState.wedgeEvalsRemaining = 0;
                                            if (!recentReload) {
                                                doTwitchPlayerTask(false, true, 'early');
                                            } else {
                                                console.log('[AD DEBUG] Post-break wedge reload SUPPRESSED — a reload fired <15s ago; relying on it');
                                            }
                                        } else {
                                            doTwitchPlayerTask(true, false);
                                        }
                                        playerBufferState.lastFixTime = Date.now();
                                    }
                                } else {
                                    // Ambiguous (2-4 frames): neither clearly healthy nor wedged — reset the
                                    // healthy streak but keep any accumulated evidence (matches TTV-AB).
                                    playerBufferState.wedgeHealthy = 0;
                                }
                            }
                        }
                    }
                } catch {}
            }
        }
        // Loading-circle health check: during an ad strip+recovery loop the normal buffer monitor
        // is gated off (isActivelyStrippingAds), so a visibly stalled player would otherwise wait
        // for the worker's poll-based early reload (~10s). This catches the visible stall ~3s after
        // it starts and triggers a reload directly, eliminating most of the loading-circle window.
        if (isActivelyStrippingAds && playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const video = player?.getHTMLVideoElement?.();
                if (video && !video.ended && !playerBufferState.userPauseIntent) {
                    // Track whether the player has ever had data — distinguishes a real stall
                    // (had data, lost data) from initial player init (never had data yet).
                    // Without this, fresh page load + preroll causes PR #96 to misfire repeatedly
                    // because readyState=0 is normal during init.
                    if (video.readyState >= 3) {
                        playerBufferState.hasHadData = true;
                    }
                    const isStalled = video.readyState < 3 && (video.paused || video.networkState === 2);
                    const stallReloadCooldown = 15000;
                    const cooldownExpired = !playerBufferState.lastAdStallReloadAt || (Date.now() - playerBufferState.lastAdStallReloadAt) > stallReloadCooldown;
                    // Don't fire loading-circle reload if ANY reload happened recently — readyState=0
                    // is the expected transient state during a reload's MediaSource teardown. Without
                    // this, an early-reload in flight can trigger a redundant loading-circle reload.
                    const recentReload = playerBufferState.lastReloadAt && (Date.now() - playerBufferState.lastReloadAt) < stallReloadCooldown;
                    if (isStalled && cooldownExpired && !recentReload && playerBufferState.hasHadData) {
                        if (!playerBufferState.adStallStartAt) {
                            playerBufferState.adStallStartAt = Date.now();
                        } else if ((Date.now() - playerBufferState.adStallStartAt) > 3000) {
                            console.log('[AD DEBUG] Loading circle detected during ad break (' + ((Date.now() - playerBufferState.adStallStartAt) / 1000).toFixed(1) + 's stall, readyState=' + video.readyState + ') — early reload');
                            playerBufferState.lastAdStallReloadAt = Date.now();
                            playerBufferState.adStallStartAt = 0;
                            // Hard reload: a stuck media player needs its MediaSource rebuilt, not just an m3u8 refetch.
                            doTwitchPlayerTask(false, true, 'early');
                        }
                    } else if (!isStalled) {
                        playerBufferState.adStallStartAt = 0;
                    }
                }
            } catch {}
        } else if (!isActivelyStrippingAds && playerBufferState.adStallStartAt) {
            playerBufferState.adStallStartAt = 0;
        }
        const isLive = playerForMonitoringBuffering?.state?.props?.content?.type === 'live';
        if (playerBufferState.isLive && !isLive) {
            updateAdblockBanner({
                hasAds: false
            });
        }
        playerBufferState.isLive = isLive;
        // Force immediate tick when tab becomes visible so stalls are caught fast on return
        if (typeof document !== 'undefined' && !monitorPlayerBuffering.visibilityHooked) {
            monitorPlayerBuffering.visibilityHooked = true;
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden && !monitorPlayerBuffering.pendingTick) {
                    monitorPlayerBuffering.pendingTick = true;
                    setTimeout(() => { monitorPlayerBuffering.pendingTick = false; monitorPlayerBuffering(); }, 100);
                }
            });
        }
        // Catch persistent ad-break overlays (e.g. "taking an ad break / stick around")
        // even after hasAds has transitioned to false. updateAdblockBanner only calls
        // hideTwitchAdOverlays during the active ad break; some overlays have their own
        // lifecycle and stay visible afterwards. Running here on every monitor tick
        // (1-3s cadence) keeps them hidden without a dedicated interval.
        try { hideTwitchAdOverlays(); } catch {}
        // Visibility-aware backoff: poll 3x slower when tab is hidden (but NOT during PiP — user is still watching).
        // Exception: don't back off during an active ad break — hidden-tab recovery (backup search → reload) is
        // already slowed by browser timer clamping; the 3x backoff compounds the "stuck loading until refocus"
        // stall some users hit when a break starts on a backgrounded tab (issue #129). Workaround, not a full fix:
        // background media deprioritization is browser-level. Negligible cost — only polls faster while hidden + in-break.
        const shouldThrottle = typeof document !== 'undefined' && document.hidden && !document.pictureInPictureElement && !playerBufferState.inAdBreak;
        const nextDelay = shouldThrottle ? PlayerBufferingDelay * 3 : PlayerBufferingDelay;
        setTimeout(monitorPlayerBuffering, nextDelay);
    }
    // document.querySelector('video') returns the first <video> in the DOM, which since
    // July 2026 can be a separate Twitch ad element beside the player or in chat (#249).
    // Skip anything the guard below has marked, so mute/playbackRate work always lands on
    // the real player instead of being aimed at — or skipped because of — an ad element.
    function getPlayerVideoElement() {
        const videos = document.getElementsByTagName('video');
        for (let i = 0; i < videos.length; i++) {
            if (!videos[i].dataset.tasAdHidden) { return videos[i]; }
        }
        return null;
    }
    // Hide Twitch's ad break / Turbo promo / stream display ad overlays when we're already blocking ads
    function hideTwitchAdOverlays() {
        if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) return;
        // Hide stream display ad (SDA) wrapper
        const sdaElements = document.querySelectorAll('[data-test-selector="sda-wrapper"]');
        for (let i = 0; i < sdaElements.length; i++) {
            if (!sdaElements[i].dataset.tasHidden) {
                sdaElements[i].dataset.tasHidden = '';
                sdaElements[i].style.setProperty('display', 'none', 'important');
                if (!loggedSdaHide) {
                    loggedSdaHide = true;
                    console.log('[AD DEBUG] Hidden Twitch stream display ad');
                }
            }
        }
        // Separate video-ad guard (mirrors GosuDRM/TTV-AB v12.0.1-12.0.8 — issue #249): since
        // July 2026 Twitch renders standalone <video> ad elements beside the player and in chat
        // — a second "player" with a Play-ad button. They are delivered outside the m3u8, so
        // neither segment stripping nor backup-swapping touches them.
        // Matched ONLY on the Amazon ad-CDN host. That is the safety property: the live stream is
        // fed by MediaSource and always carries a blob: URL, so the primary player can never match
        // this test. The player-owned element is skipped as a second, independent guard.
        // Muted + paused as well as hidden — a display:none <video> still plays audio (TTV-AB v12.0.7).
        const primaryVideo = playerForMonitoringBuffering?.player?.getHTMLVideoElement?.();
        const allVideos = document.getElementsByTagName('video');
        for (let i = 0; i < allVideos.length; i++) {
            const vid = allVideos[i];
            let adHost = '';
            try {
                const vidSrc = vid.currentSrc || vid.getAttribute('src') || '';
                if (vidSrc && !vidSrc.startsWith('blob:')) {
                    const host = new URL(vidSrc, document.location.href).hostname.toLowerCase();
                    if (host === 'media-amazon.com' || host.endsWith('.media-amazon.com')) {
                        adHost = host;
                    }
                }
            } catch {}
            if (adHost && vid !== primaryVideo) {
                // Re-assert every tick rather than marking once: a React re-render can drop the
                // inline style while keeping the element, and a one-shot marker would never re-hide it.
                vid.style.setProperty('display', 'none', 'important');
                try { vid.muted = true; if (!vid.paused) vid.pause(); } catch {}
                if (!vid.dataset.tasAdHidden) {
                    // '1', not '': dataset returns the empty string as-is, which is falsy —
                    // the dedup, the restore branch and getPlayerVideoElement() would all misread it.
                    vid.dataset.tasAdHidden = '1';
                    console.log('[AD DEBUG] Hidden separate Twitch video ad (' + adHost + ') — issue #249');
                }
            } else if (vid.dataset.tasAdHidden && !adHost) {
                // Twitch RECYCLES <video> nodes: an element that held an ad can later be handed real
                // content. Without this it would stay display:none + muted forever — invisible content.
                // Deliberately not gated on the primary check, so an element promoted to primary is
                // still restored. Mirrors TTV-AB v12.0.2 ("safely restores videos that Twitch reuses").
                delete vid.dataset.tasAdHidden;
                vid.style.removeProperty('display');
                try { vid.muted = false; } catch {}
                console.log('[AD DEBUG] Restored recycled <video> — source is no longer an ad (#249)');
            }
        }
    }
    function updateAdblockBanner(data) {
        if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) {
            cachedPlayerRootDiv = document.querySelector('.video-player');
        }
        const playerRootDiv = cachedPlayerRootDiv;
        if (playerRootDiv != null) {
            let adBlockDiv = null;
            adBlockDiv = playerRootDiv.querySelector('.tas-adblock-overlay');
            if (adBlockDiv == null) {
                adBlockDiv = document.createElement('div');
                adBlockDiv.className = 'tas-adblock-overlay';
                adBlockDiv.innerHTML = '<div class="player-adblock-notice" style="position: absolute; top: 8px; left: 8px; z-index: 10; display: flex; align-items: center; gap: 5px; padding: 3px 8px 3px 3px; border-radius: 9px; background: rgba(0, 0, 0, 0.5); color: rgba(255, 255, 255, 0.78); font: 500 11px/1.3 Inter, Roobert, Arial, sans-serif; white-space: nowrap; pointer-events: none;">'
                    + '<span style="display: grid; place-items: center; width: 14px; height: 14px; border-radius: 4px; background: rgba(145, 71, 255, 0.85); flex-shrink: 0;"><svg viewBox="0 0 20 20" width="8" height="8" aria-hidden="true"><path d="M7 4.8v10.4c0 .5.56.8.98.53l7.9-5.2a.63.63 0 0 0 0-1.06l-7.9-5.2A.63.63 0 0 0 7 4.8z" fill="#fff"/></svg></span>'
                    + '<p style="margin: 0;"></p></div>';
                adBlockDiv.style.display = 'none';
                adBlockDiv.P = adBlockDiv.querySelector('p');
                playerRootDiv.appendChild(adBlockDiv);
            }
            if (adBlockDiv != null) {
                isActivelyStrippingAds = data.isStrippingAdSegments;
                adBlockDiv.P.textContent = 'Реклама скрыта' + (data.isMidroll ? ' · мидролл' : '') + (data.activeBackupPlayerType ? ' · резерв ' + data.activeBackupPlayerType : (data.isStrippingAdSegments ? ' · вырезаем' : ''));// + (data.numStrippedAdSegments > 0 ? \` (\${data.numStrippedAdSegments})\` : '');
                adBlockDiv.style.display = data.hasAds && playerBufferState.isLive && playerRootDiv.clientWidth >= 480 ? 'block' : 'none';
            }
            if (data.hasAds) {
                hideTwitchAdOverlays();
            }
        }
    }
    // Traverse React's fiber tree to find Twitch's player and player state instances
    function getPlayerAndState() {
        function findReactNode(root, constraint) {
            if (root.stateNode && constraint(root.stateNode)) {
                return root.stateNode;
            }
            let node = root.child;
            while (node) {
                const result = findReactNode(node, constraint);
                if (result) {
                    return result;
                }
                node = node.sibling;
            }
            return null;
        }
        function findReactRootNode() {
            let reactRootNode = null;
            if (!cachedRootNode) {
                cachedRootNode = document.querySelector('#root');
            }
            const rootNode = cachedRootNode;
            if (rootNode && rootNode._reactRootContainer && rootNode._reactRootContainer._internalRoot && rootNode._reactRootContainer._internalRoot.current) {
                reactRootNode = rootNode._reactRootContainer._internalRoot.current;
            }
            if (reactRootNode == null && rootNode != null) {
                const containerName = Object.keys(rootNode).find(x => x.startsWith('__reactContainer') || x.startsWith('__reactFiber'));
                if (containerName != null) {
                    reactRootNode = rootNode[containerName];
                }
            }
            return reactRootNode;
        }
        const reactRootNode = findReactRootNode();
        if (!reactRootNode) {
            return null;
        }
        // Primary: named property lookup
        let player = findReactNode(reactRootNode, node => node.setPlayerActive && node.props && node.props.mediaPlayerInstance);
        player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : null;
        if (player?.playerInstance) {
            player = player.playerInstance;
        }
        // Fallback: structural match if Twitch obfuscates property names
        if (!player) {
            player = findReactNode(reactRootNode, node => node.getHTMLVideoElement && node.getBufferDuration && node.core?.state);
        }
        // Primary: named property lookup
        const playerState = findReactNode(reactRootNode, node => node.setSrc && node.setInitialPlaybackSettings);
        // Fallback: structural match — setSrc exists but setInitialPlaybackSettings was renamed
        const playerStateFallback = !playerState ? findReactNode(reactRootNode, node => node.setSrc && node.setStreamManagerNode && !node.getHTMLVideoElement) : null;
        // Fallback 2: TTV-AB's approach — videoPlayerInstance with playerMode
        const playerStateFallback2 = !playerState && !playerStateFallback ? findReactNode(reactRootNode, node => node.state?.videoPlayerInstance?.playerMode !== undefined)?.state?.videoPlayerInstance : null;
        const finalPlayerState = playerState || playerStateFallback || playerStateFallback2;
        // Grace period before logging "not found" warnings. The buffer monitor can tick
        // before React has finished mounting the player, leading to a false-positive
        // log that fires once on every page load. Only log if the null state persists
        // for 10+ seconds — by then React is definitely mounted and a persistent null
        // indicates real API drift (Twitch renamed setPlayerActive/setSrc/etc).
        if (!player) {
            if (!getPlayerAndState.firstPlayerNullAt) getPlayerAndState.firstPlayerNullAt = Date.now();
            if (!getPlayerAndState.loggedNoPlayer && (Date.now() - getPlayerAndState.firstPlayerNullAt) > 10000) {
                getPlayerAndState.loggedNoPlayer = true;
                console.log('[AD DEBUG] Player not found for 10s+ — Twitch may have renamed setPlayerActive/mediaPlayerInstance');
            }
        } else {
            getPlayerAndState.firstPlayerNullAt = 0;// reset on successful find
        }
        if (!finalPlayerState) {
            if (!getPlayerAndState.firstStateNullAt) getPlayerAndState.firstStateNullAt = Date.now();
            if (!getPlayerAndState.loggedNoState && (Date.now() - getPlayerAndState.firstStateNullAt) > 10000) {
                getPlayerAndState.loggedNoState = true;
                console.log('[AD DEBUG] Player state not found for 10s+ — Twitch may have renamed setSrc/setInitialPlaybackSettings');
            }
        } else {
            getPlayerAndState.firstStateNullAt = 0;// reset on successful find
        }
        return  {
            player: player,
            state: finalPlayerState
        };
    }
    // Apple touch-device detection. iPadOS 13+ reports navigator.platform 'MacIntel' with a desktop
    // Safari UA — distinguished from a real Mac only by touch support (real Macs report maxTouchPoints 0).
    // iPhone/iPod/older iPadOS report platform directly.
    const isAppleTouchDevice = (function() {
        try {
            const p = navigator.platform || '';
            if (/^(iPhone|iPad|iPod)/.test(p)) return true;
            return p === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
        } catch { return false; }
    })();
    // On Apple touch devices a hard reload re-instantiates the media element (setSrc isNewMediaPlayerInstance),
    // which iOS/iPadOS treats as not user-gesture-"blessed" → play() is rejected → black frame + native play
    // icon the user must tap (issue: iPad ad black-screen). Downgrade hard reloads to soft so the existing
    // blessed element is reused and resumes without a tap. Opt-out: twitchAdSolutions_iosSoftReload=false.
    const iosSoftReload = isAppleTouchDevice && (function() {
        try { return localStorage.getItem('twitchAdSolutions_iosSoftReload') !== 'false'; } catch { return true; }
    })();
    // Pause/play or fully reload the Twitch player, preserving quality/volume settings
    function doTwitchPlayerTask(isPausePlay, isReload, reloadKind) {
        const playerAndState = getPlayerAndState();
        if (!playerAndState) {
            console.log('Could not find react root');
            return;
        }
        const player = playerAndState.player;
        const playerState = playerAndState.state;
        if (!player) {
            console.log('Could not find player');
            return;
        }
        if (!playerState) {
            console.log('Could not find player state');
            return;
        }
        if ((isReload || isPausePlay) && window.__reyohohoPlayerRecovery && !window.__reyohohoPlayerRecovery.canReload('vaft')) {
            if (isReload) postTwitchWorkerMessage('ReloadSkipped');
            return;
        }
        const wasPaused = player.isPaused() || player.core?.paused;
        if (wasPaused) {
            // User deliberately paused — respect their intent, don't auto-resume
            if (playerBufferState.userPauseIntent) {
                if (!playerBufferState.loggedPauseIntent) {
                    playerBufferState.loggedPauseIntent = true;
                    console.log('[AD DEBUG] Respecting user pause intent — skipping auto-resume');
                }
                return;
            }
            // If WE recently called pause/play and player is still paused, retry play (stuck from autoplay policy or ad-state interference)
            if (playerBufferState.weJustPaused && (Date.now() - playerBufferState.weJustPaused) < 10000) {
                try { player.play()?.catch?.(() => {}); } catch {}
            }
            return;
        }
        if (!wasPaused) {
            playerBufferState.weJustPaused = 0;
        }
        playerBufferState.lastFixTime = Date.now();
        playerBufferState.numSame = 0;
        if (isPausePlay) {
            player.pause();
            player.play()?.catch?.(() => {});
            playerBufferState.weJustPaused = Date.now();
            return;
        }
        if (isReload && document.pictureInPictureElement) {
            // Downgrade to pause/play to preserve PiP — setSrc exits PiP
            player.pause();
            player.play()?.catch?.(() => {});
            console.log('[AD DEBUG] Downgraded reload to pause/play to preserve PiP');
            return;
        }
        if (isReload) {
            // Skip reload if the player is already healthy — avoids disrupting smooth playback.
            // But if we're way behind live edge (e.g. after a long ad break), proceed with reload to reset latency.
            const video = player.getHTMLVideoElement?.();
            if (video && video.readyState >= 3 && !video.paused && !video.ended) {
                let latencySec = 0;
                let latencyKnown = false;
                try {
                    if (video.seekable && video.seekable.length > 0) {
                        const seekableEnd = video.seekable.end(video.seekable.length - 1);
                        if (Number.isFinite(seekableEnd)) {
                            const calc = Math.max(0, seekableEnd - video.currentTime);
                            // Sanity cap: values >1h indicate garbage from the Media Source API
                            // (seen right after a reload while the seekable range is in a transient state).
                            if (calc < 3600) {
                                latencySec = calc;
                                latencyKnown = true;
                            }
                        }
                    }
                } catch (e) {}
                if (!latencyKnown) {
                    console.log('[AD DEBUG] Latency unknown (seekable unavailable) — proceeding with reload');
                } else if (latencySec > 7) {
                    console.log('[AD DEBUG] Player playing but ' + latencySec.toFixed(1) + 's behind live — proceeding with reload to reset latency');
                } else {
                    console.log('[AD DEBUG] Skipping reload — player healthy (readyState=' + video.readyState + ', playing, latency=' + latencySec.toFixed(1) + 's)');
                    postTwitchWorkerMessage('ReloadSkipped');
                    return;
                }
            }
        }
        if (isReload) {
            const lsKeyQuality = 'video-quality';
            const lsKeyMuted = 'video-muted';
            const lsKeyVolume = 'volume';
            const lsKeyLowLatency = 'lowLatencyModeEnabled';// Preserve user's low-latency toggle across reloads (TTV-AB parity)
            const lsKeyPersistence = 'persistenceEnabled';// Preserve autoplay/persistence toggle across reloads (TTV-AB parity)
            let currentQualityLS = null;
            let currentMutedLS = null;
            let currentVolumeLS = null;
            let currentLowLatencyLS = null;
            let currentPersistenceLS = null;
            try {
                currentQualityLS = localStorage.getItem(lsKeyQuality);
                currentMutedLS = localStorage.getItem(lsKeyMuted);
                currentVolumeLS = localStorage.getItem(lsKeyVolume);
                currentLowLatencyLS = localStorage.getItem(lsKeyLowLatency);
                currentPersistenceLS = localStorage.getItem(lsKeyPersistence);
                if (localStorageHookFailed && player?.core?.state) {
                    localStorage.setItem(lsKeyMuted, JSON.stringify({default:player.core.state.muted}));
                    localStorage.setItem(lsKeyVolume, player.core.state.volume);
                }
                if (player?.core?.state?.quality?.group) {
                    localStorage.setItem(lsKeyQuality, JSON.stringify({default:player.core.state.quality.group}));
                }
            } catch {}
            playerBufferState.lastReloadAt = Date.now();
            playerBufferState.adStallStartAt = 0;// clear stale stall timer so post-reload readyState=0 isn't attributed to pre-reload stall
            playerBufferState.userPauseIntent = false;
            playerBufferState.loggedPauseIntent = false;
            // playerForMonitoringBuffering re-acquired fresh every tick — no manual invalidation needed
            // Hard reload for 'early' (mid-break escape — fresh session gets new ad-decision bucket).
            // Soft reload for 'post-ad' (smooth transition, no black screen teardown).
            // Apple touch devices: force soft — a new media instance needs a user tap to resume (black-screen + play icon).
            const hardReload = reloadKind === 'early' && !iosSoftReload;
            // Decoupled from hardReload on purpose. The iOS downgrade below exists to keep the
            // media element user-gesture-blessed, which only requires skipping the new media
            // instance — not the token refresh. An 'early' reload after an autoplay commit
            // depends on refreshAccessToken to leave the autoplay-scoped 360p variant ladder;
            // without it an iOS user stays pinned at 360p, since 'early' is always downgraded
            // here and 'post-ad' is soft by definition, so nothing refreshes the token again.
            const refreshToken = reloadKind === 'early';
            if (reloadKind === 'early' && iosSoftReload) {
                console.log('[AD DEBUG] iOS/iPadOS: downgrading hard reload to soft — keeps media element user-gesture-blessed (avoids black-screen + play-icon stall); access-token refresh is retained, so Source quality can still be restored. Opt-out: twitchAdSolutions_iosSoftReload=false');
            }
            console.log('[AD DEBUG] Reloading Twitch player' + (hardReload ? ' (hard)' : ' (soft)'));
            // Pre-mute through hard reload to hide the MediaSource-teardown audio click.
            // New MSE initialization crosses a discontinuity boundary that produces an
            // audible pop on first frames. Restored on \`canplay\` (audio decodable) with a
            // 1500ms safety cap. Skipped if user was already muted (preserves intent).
            // Existing 3000ms LS-restore timer below acts as ultimate backstop.
            if (hardReload) {
                try {
                    const v = getPlayerVideoElement();
                    const wasInitiallyUnmuted = v && !v.muted;
                    // Issue #200 fix: also set up restore+backstop when the element is already
                    // muted IF vaft has successfully unmuted at any point earlier this session.
                    // Strong signal of Twitch's silent re-mute pattern (confirmed via v633
                    // diagnostic logs) rather than user-initiated mute. Without this, AFK
                    // users come back to persistently-muted streams (Tgod1991 on v635). First-
                    // session-mute users have vaftEverUnmuted=false → backstop never engages
                    // → mute respected. Disabled by twitchAdSolutions_recoverFromSilentMute=
                    // false for users who deliberately mute mid-session.
                    const shouldRecover = playerBufferState.vaftEverUnmuted && RecoverFromSilentMute;
                    if (v && (wasInitiallyUnmuted || shouldRecover)) {
                        if (wasInitiallyUnmuted) {
                            v.muted = true;
                        }
                        // setSrc({isNewMediaPlayerInstance:true}) replaces the <video> element,
                        // so a listener on the original \`v\` never fires — events fire on the
                        // new element. Listen on document (capture phase) instead so we catch
                        // them regardless of which <video> Twitch attaches the new MediaSource
                        // to. Three event triggers are wired up because Edge dispatches
                        // \`loadeddata\` / \`playing\` independently of \`canplay\` and any of them
                        // is sufficient signal that the new element is ready for unmute.
                        // First-fired wins via the idempotent \`done\` guard.
                        let done = false;
                        const restore = () => {
                            if (done) return;
                            done = true;
                            document.removeEventListener('canplay', listener, true);
                            document.removeEventListener('playing', listener, true);
                            document.removeEventListener('loadeddata', listener, true);
                            try {
                                const cur = getPlayerVideoElement();
                                if (cur) {
                                    cur.muted = false;
                                    playerBufferState.vaftEverUnmuted = true;
                                }
                                // Undo OUR pre-mute if it landed on a different element than \`cur\`.
                                // \`cur\` is whichever <video> is first in the DOM — not necessarily the one
                                // we muted, now that Twitch renders extra <video> elements for side/chat
                                // ads (#249), and Firefox's PiP is browser-native so the
                                // document.pictureInPictureElement reload guard never fires there (#248).
                                // Gated on wasInitiallyUnmuted so it only ever clears a mute we set —
                                // it can never unmute an ad video. No-op on a normal hard reload, where
                                // the old element is disconnected.
                                if (v && v !== cur && v.isConnected && v.muted && wasInitiallyUnmuted) {
                                    v.muted = false;
                                    console.log('[AD DEBUG] Restore — cleared leaked pre-mute on the original element (cur resolved to a different <video>) — issue #248');
                                }
                            } catch {}
                        };
                        const listener = (e) => {
                            if (e.target && e.target.tagName === 'VIDEO') restore();
                        };
                        document.addEventListener('canplay', listener, true);
                        document.addEventListener('playing', listener, true);
                        document.addEventListener('loadeddata', listener, true);
                        setTimeout(restore, 4000);// Bumped 2500ms → 4000ms for Edge slow-init slack — issue #200 follow-up reports muted state on hard reloads where MSE init exceeded 2500ms.
                        // Final backstop: if the player ends up muted at 5500ms despite our
                        // restore (Twitch's own LS-restore at ~3000ms can re-mute if the
                        // captured pre-reload muted snapshot was true), force one more
                        // unmute. Idempotent — no-op if already unmuted. Skipped if the user
                        // explicitly muted (\`weJustPaused\` paths preserve user-mute intent;
                        // checking \`playerBufferState.userPauseIntent\` here is a cheap proxy
                        // — pause+mute are conceptually correlated by Twitch's player code).
                        setTimeout(() => {
                            try {
                                const cur = getPlayerVideoElement();
                                if (cur && cur.muted) {
                                    if (playerBufferState.userPauseIntent) {
                                        console.log('[AD DEBUG] Hard reload backstop SKIPPED — element muted at 5500ms but userPauseIntent set (likely false-positive pause event during MSE teardown — issue #200 follow-up)');
                                    } else {
                                        cur.muted = false;
                                        playerBufferState.vaftEverUnmuted = true;
                                        console.log('[AD DEBUG] Hard reload backstop unmute fired — element was still muted at 5500ms (initial: ' + (wasInitiallyUnmuted ? 'unmuted, we pre-muted' : 'already-muted on entry — recovering from silent Twitch re-mute') + ')');
                                    }
                                }
                                // Same leaked-pre-mute catch as in restore(), at the backstop — see #248.
                                if (v && v !== cur && v.isConnected && v.muted && wasInitiallyUnmuted
                                    && !playerBufferState.userPauseIntent) {
                                    v.muted = false;
                                    console.log('[AD DEBUG] Backstop — cleared leaked pre-mute on the original element (cur resolved to a different <video>) — issue #248');
                                }
                            } catch {}
                        }, 5500);
                    }
                } catch {}
            }
            // Set weJustPaused so the pause-listener filters out the MSE-teardown
            // pause event that Twitch dispatches on the old <video> during setSrc.
            // Without this, userPauseIntent would falsely flip to true during the
            // reload window, blocking the 5500ms backstop's unmute on stuck-muted
            // recovery (issue #200 follow-up). Reuses the existing 2s pause-listener
            // guard.
            // refreshToken as well as hardReload: a token refresh swaps the source even when
            // the media instance is reused (the iOS downgrade), so Twitch can still dispatch
            // the teardown pause. Unarmed, that reads as userPauseIntent and suppresses the
            // unmute backstop — muted stream on exactly the devices this path targets.
            if (hardReload || refreshToken) {
                playerBufferState.weJustPaused = Date.now();
            }
            window.__reyohohoPlayerRecovery?.noteReload('vaft');
            playerState.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: refreshToken });
            postTwitchWorkerMessage('TriggeredPlayerReload');
            player.play()?.catch?.(() => {});
            // Always restore muted/volume state after reload — Chrome autoplay policy can force muted.
            // Block must always run: if Twitch hasn't written LS values yet (fresh session, private mode,
            // cleared cache), the video still needs unmute after Chrome's autoplay mute on reload.
            {
                setTimeout(() => {
                    try {
                        if (currentQualityLS) {
                            localStorage.setItem(lsKeyQuality, currentQualityLS);
                        }
                        if (currentMutedLS) {
                            localStorage.setItem(lsKeyMuted, currentMutedLS);
                        }
                        if (currentVolumeLS) {
                            localStorage.setItem(lsKeyVolume, currentVolumeLS);
                        }
                        if (currentLowLatencyLS !== null) {
                            localStorage.setItem(lsKeyLowLatency, currentLowLatencyLS);
                        }
                        if (currentPersistenceLS !== null) {
                            localStorage.setItem(lsKeyPersistence, currentPersistenceLS);
                        }
                        const videos = document.getElementsByTagName('video');
                        // Respect user's mute intent: only force-unmute if LS didn't say mute.
                        // Twitch writes video-muted as '{"default":true}' when user muted via UI;
                        // Chrome autoplay policy can mute even if user didn't (no LS signal).
                        const userIntendedMute = currentMutedLS && currentMutedLS.includes('"default":true');
                        if (videos.length > 0 && videos[0].muted && !userIntendedMute) {
                            videos[0].muted = false;
                        }
                        // Correct live drift after reload.
                        // For hard reload with large drift (>5s), hard-seek to live edge to flush
                        // any A/V timestamp desync from strip+BLANK_MP4+recovery activity. Drift
                        // correction at 1.1x would take minutes to catch up 30-60s of drift.
                        // For soft reload or small drift, use existing gradual catch-up.
                        if (videos.length > 0 && videos[0].buffered.length > 0 && videos[0].readyState >= 3) {
                            const liveEdge = videos[0].buffered.end(videos[0].buffered.length - 1);
                            const drift = liveEdge - videos[0].currentTime;
                            if (hardReload && drift > 5 && Number.isFinite(liveEdge) && liveEdge < 3600) {
                                console.log('[AD DEBUG] Post-hard-reload seek to live — ' + drift.toFixed(1) + 's behind, jumping to live edge to flush A/V drift');
                                videos[0].currentTime = liveEdge;
                            } else if (drift > 2) {
                                console.log('[AD DEBUG] Post-reload live drift correction: ' + drift.toFixed(1) + 's behind');
                                startDriftCorrection(videos[0]);
                            }
                        }
                    } catch {}
                }, 3000);
            }
            return;
        }
    }
    window.reloadTwitchPlayer = () => {
        doTwitchPlayerTask(false, true);
    };
    function postTwitchWorkerMessage(key, value) {
        twitchWorkers.forEach((worker) => {
            worker.postMessage({key: key, value: value});
        });
    }
    async function handleWorkerFetchRequest(fetchRequest) {
        // 5s AbortController timeout. The worker uses this path for GQL requests
        // (access tokens + ad-spoof beacons). Without a timeout, a hung GQL endpoint
        // would block the worker's backup-search loop indefinitely (until browser's
        // ~30s default), turning a slow-network blip into a multi-second player
        // freeze during the ad break. 5s is well above normal Twitch GQL response
        // (<1s) but bounds worst-case wait. AbortError flows through the existing
        // catch + FailedBackupPlayerTypes lockout naturally.
        const controller = new AbortController();
        const timeoutMs = 5000;
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await window.realFetch(fetchRequest.url, {
                ...fetchRequest.options,
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            const responseBody = await response.text();
            const responseObject = {
                id: fetchRequest.id,
                status: response.status,
                statusText: response.statusText,
                ok: response.ok,
                redirected: response.redirected,
                type: response.type,
                url: response.url,
                headers: Object.fromEntries(response.headers.entries()),
                body: responseBody
            };
            return responseObject;
        } catch (error) {
            clearTimeout(timeoutId);
            return {
                id: fetchRequest.id,
                error: error.name === 'AbortError' ? 'GQL fetch timeout (' + (timeoutMs / 1000) + 's)' : error.message
            };
        }
    }
    // Hook fetch() in the window scope to capture auth headers and modify player type requests
    function hookFetch() {
        console.log('[AD DEBUG] Window fetch hook installed');
        let hasLoggedHeaders = false;
        const realFetch = window.fetch;
        window.realFetch = realFetch;
        window.fetch = maskAsNative(function(url, init) {
            if (typeof url === 'string') {
                if (url.includes('gql')) {
                    let deviceId = init.headers['X-Device-Id'];
                    if (typeof deviceId !== 'string') {
                        deviceId = init.headers['Device-ID'];
                    }
                    if (typeof deviceId === 'string' && GQLDeviceID != deviceId) {
                        GQLDeviceID = deviceId;
                        postTwitchWorkerMessage('UpdateDeviceId', GQLDeviceID);
                    }
                    if (typeof init.headers['Client-Version'] === 'string' && init.headers['Client-Version'] !== ClientVersion) {
                        postTwitchWorkerMessage('UpdateClientVersion', ClientVersion = init.headers['Client-Version']);
                    }
                    if (typeof init.headers['Client-Session-Id'] === 'string' && init.headers['Client-Session-Id'] !== ClientSession) {
                        postTwitchWorkerMessage('UpdateClientSession', ClientSession = init.headers['Client-Session-Id']);
                    }
                    if (typeof init.headers['Client-Integrity'] === 'string' && init.headers['Client-Integrity'] !== ClientIntegrityHeader) {
                        postTwitchWorkerMessage('UpdateClientIntegrityHeader', ClientIntegrityHeader = init.headers['Client-Integrity']);
                    }
                    if (typeof init.headers['Authorization'] === 'string' && init.headers['Authorization'] !== AuthorizationHeader) {
                        postTwitchWorkerMessage('UpdateAuthorizationHeader', AuthorizationHeader = init.headers['Authorization']);
                    }
                    if (!hasLoggedHeaders && GQLDeviceID && AuthorizationHeader) {
                        hasLoggedHeaders = true;
                        console.log('[AD DEBUG] GQL headers captured — DeviceId: ' + (GQLDeviceID ? 'yes' : 'no') + ', Auth: ' + (AuthorizationHeader ? 'yes' : 'no') + ', Integrity: ' + (ClientIntegrityHeader ? 'yes' : 'no'));
                    }
                    // Get rid of mini player above chat - TODO: Reject this locally instead of having server reject it
                    if (init && typeof init.body === 'string' && init.body.includes('PlaybackAccessToken') && init.body.includes('picture-by-picture')) {
                        init.body = '';
                    }
                    if (ForceAccessTokenPlayerType && typeof init.body === 'string' && init.body.includes('PlaybackAccessToken')) {
                        let replacedPlayerType = '';
                        const newBody = JSON.parse(init.body);
                        if (Array.isArray(newBody)) {
                            for (let i = 0; i < newBody.length; i++) {
                                if (newBody[i]?.variables?.playerType && newBody[i]?.variables?.playerType !== ForceAccessTokenPlayerType) {
                                    replacedPlayerType = newBody[i].variables.playerType;
                                    newBody[i].variables.playerType = ForceAccessTokenPlayerType;
                                }
                            }
                        } else {
                            if (newBody?.variables?.playerType && newBody?.variables?.playerType !== ForceAccessTokenPlayerType) {
                                replacedPlayerType = newBody.variables.playerType;
                                newBody.variables.playerType = ForceAccessTokenPlayerType;
                            }
                        }
                        if (replacedPlayerType) {
                            console.log(\`[AD DEBUG] Replaced '\${replacedPlayerType}' player type with '\${ForceAccessTokenPlayerType}' player type\`);
                            init.body = JSON.stringify(newBody);
                        }
                    }
                }
                if (url.includes('edge.ads.twitch.tv')) {
                    if (url.includes('PAUSE_ADS')) {
                        console.log('[AD DEBUG] Blocked PAUSE_ADS request — pause ads break playback when ad endpoint is blocked');
                        return Promise.resolve(new Response('', { status: 204, statusText: 'No Content' }));
                    }
                    const csaiType = url.includes('bp=midroll') ? 'midroll' : url.includes('bp=preroll') ? 'preroll' : 'unknown';
                    countCsaiRequest(csaiType, 'fetch');
                }
            }
            return realFetch.apply(this, arguments);
        }, 'fetch');
    }
    // Set up visibility overrides and localStorage hooks to preserve player state across reloads
    function onContentLoaded() {
        if (document.getElementById('seventv-extension')) {
            console.log('[AD DEBUG] Warning: 7TV extension detected — may cause black screen or buffering issues. If you experience problems, try disabling 7TV.');
        }
        // Resume the player on tab focus if Twitch paused it during an ad on a hidden tab.
        // Previously also spoofed document.hidden / visibilityState / hasFocus and swallowed
        // the events on the capture phase. That broke other extensions that key off real
        // visibility (e.g. BetterTTV "Mute Invisible Player"). Resume-on-focus alone is
        // enough to keep playback alive across hidden→visible transitions during ads.
        // Sync'd with TTV-AB v6.5.0.
        let wasVideoPlaying = true;
        const visibilityChange = () => {
            const videos = document.getElementsByTagName('video');
            if (videos.length === 0) return;
            if (document.hidden) {
                wasVideoPlaying = !videos[0].paused && !videos[0].ended;
                return;
            }
            if (!playerBufferState.hasStreamStarted) {
                playerBufferState.hasStreamStarted = true;
            }
            if (wasVideoPlaying && !videos[0].ended && videos[0].paused) {
                videos[0].play()?.catch?.(() => {});
            }
        };
        document.addEventListener('visibilitychange', visibilityChange);
        // Hooks for preserving volume / resolution
        try {
            const keysToCache = [
                'video-quality',
                'video-muted',
                'volume',
                'lowLatencyModeEnabled',// Low Latency
                'persistenceEnabled',// Mini Player
            ];
            const cachedValues = new Map();
            for (let i = 0; i < keysToCache.length; i++) {
                cachedValues.set(keysToCache[i], localStorage.getItem(keysToCache[i]));
            }
            const realSetItem = localStorage.setItem;
            localStorage.setItem = maskAsNative(function(key, value) {
                if (cachedValues.has(key)) {
                    cachedValues.set(key, value);
                }
                realSetItem.apply(this, arguments);
            }, 'setItem');
            const realGetItem = localStorage.getItem;
            localStorage.getItem = maskAsNative(function(key) {
                if (cachedValues.has(key)) {
                    return cachedValues.get(key);
                }
                return realGetItem.apply(this, arguments);
            }, 'getItem');
            if (localStorage.getItem === realGetItem) {
                // These hooks are useful to preserve player state on player reload
                // Firefox doesn't allow hooking of localStorage functions but chrome does
                localStorageHookFailed = true;
            }
        } catch (err) {
            console.log('localStorageHooks failed ' + err)
            localStorageHookFailed = true;
        }
    }
    declareOptions(window);
    try {
        const lsReloadAfterAd = localStorage.getItem('twitchAdSolutions_reloadPlayerAfterAd');
        if (lsReloadAfterAd !== null) {
            ReloadPlayerAfterAd = lsReloadAfterAd === 'true';
        }
        const lsReloadCooldown = parseInt(localStorage.getItem('twitchAdSolutions_reloadCooldownSeconds'));
        if (!isNaN(lsReloadCooldown) && lsReloadCooldown >= 0) {
            ReloadCooldownSeconds = lsReloadCooldown;
        }
        const lsDisableReloadCap = localStorage.getItem('twitchAdSolutions_disableReloadCap');
        if (lsDisableReloadCap !== null) {
            DisableReloadCap = lsDisableReloadCap === 'true';
        }
        const lsDriftRate = parseFloat(localStorage.getItem('twitchAdSolutions_driftCorrectionRate'));
        if (!isNaN(lsDriftRate) && lsDriftRate >= 0) {
            DriftCorrectionRate = lsDriftRate;
        }
        const lsEarlyReload = parseInt(localStorage.getItem('twitchAdSolutions_earlyReloadPollThreshold'));
        if (!isNaN(lsEarlyReload) && lsEarlyReload >= 0) {
            EarlyReloadPollThreshold = lsEarlyReload;
        }
        const lsPlayerType = localStorage.getItem('twitchAdSolutions_playerType');
        if (lsPlayerType !== null) {
            ForceAccessTokenPlayerType = lsPlayerType;
        }
        const lsPinBackup = localStorage.getItem('twitchAdSolutions_pinBackupPlayerType');
        if (lsPinBackup !== null) {
            PinBackupPlayerType = lsPinBackup === 'true';
        }
        const lsPreferLow = localStorage.getItem('twitchAdSolutions_preferLowQualityBackup');
        if (lsPreferLow === 'false') {
            PreferLowQualityBackup = false;
            console.log('[AD DEBUG] PreferLowQualityBackup disabled via localStorage — sticky CSAI path only, no autoplay fallback or escape hatch');
        }
        const lsFastAutoplay = localStorage.getItem('twitchAdSolutions_fastAutoplayFirstTry');
        if (lsFastAutoplay === 'false') {
            FastAutoplayFirstTry = false;
            console.log('[AD DEBUG] FastAutoplayFirstTry disabled via localStorage — full Source-tier probe on every break (no autoplay fast-path)');
        }
        const lsBackupSwapFirst = localStorage.getItem('twitchAdSolutions_backupSwapFirst');
        if (lsBackupSwapFirst === 'false') {
            BackupSwapFirst = false;
            console.log('[AD DEBUG] BackupSwapFirst disabled via localStorage — using sticky CSAI path (strip on native stream)');
        }
        const lsDisableAdSpoofing = localStorage.getItem('twitchAdSolutions_disableAdSpoofing');
        if (lsDisableAdSpoofing === 'false') {
            DisableAdSpoofing = false;
            console.log('[AD DEBUG] AdSpoofing enabled via localStorage opt-in — firing GQL ad-tracking beacons on ad detect');
        }
        const lsRecoverFromSilentMute = localStorage.getItem('twitchAdSolutions_recoverFromSilentMute');
        if (lsRecoverFromSilentMute === 'false') {
            RecoverFromSilentMute = false;
            console.log('[AD DEBUG] RecoverFromSilentMute disabled via localStorage — hard-reload backstop respects already-muted state, mid-session manual mutes preserved across reloads');
        }
        const lsSoftReloadNoStrip = localStorage.getItem('twitchAdSolutions_softReloadNoStrip');
        if (lsSoftReloadNoStrip === 'false') {
            SoftReloadNoStrip = false;
            console.log('[AD DEBUG] SoftReloadNoStrip disabled via localStorage — post-ad reload always hard, even on no-strip CSAI breaks (issue #129)');
        }
        const lsDisablePostBreakWedge = localStorage.getItem('twitchAdSolutions_disablePostBreakWedge');
        if (lsDisablePostBreakWedge === 'true') {
            DisablePostBreakWedge = true;
            console.log('[AD DEBUG] Post-break video-wedge recovery DISABLED via localStorage — audio-alive/video-frozen after a break will not be auto-recovered');
        }
        const lsHideAdOverlay = localStorage.getItem('twitchAdSolutions_hideAdOverlay');
        if (lsHideAdOverlay === 'true') {
            const style = document.createElement('style');
            style.textContent = '.tas-adblock-overlay { display: none !important; }';
            (document.head || document.documentElement).appendChild(style);
        }
    } catch {}
    console.log('[AD DEBUG] Config: ReloadPlayerAfterAd = ' + ReloadPlayerAfterAd + ', ForceAccessTokenPlayerType = ' + ForceAccessTokenPlayerType + ', PinBackupPlayerType = ' + PinBackupPlayerType);
    // ReYohoho: share reload timing and ad state with the independent watchdog.
    if (window.__reyohohoPlayerRecovery) {
        window.__reyohohoPlayerRecovery.vaft = {
            state: playerBufferState,
            getPlayerAndState,
            isStripping: () => isActivelyStrippingAds
        };
    }

    hookWindowWorker();
    hookFetch();
    // Hook XHR to detect CSAI ad requests that bypass fetch
    const realXHROpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = maskAsNative(function(method, url) {
        if (typeof url === 'string' && url.includes('edge.ads.twitch.tv')) {
            const csaiType = url.includes('bp=midroll') ? 'midroll' : url.includes('bp=preroll') ? 'preroll' : 'unknown';
            countCsaiRequest(csaiType, 'xhr');
        }
        return realXHROpen.apply(this, arguments);
    }, 'open');
    if (PlayerBufferingFix) {
        monitorPlayerBuffering();
    }
    if (document.readyState === "complete" || document.readyState === "interactive") {
        onContentLoaded();
    } else {
        window.addEventListener("DOMContentLoaded", function() {
            onContentLoaded();
        });
    }
    window.simulateAds = (depth) => {
        if (depth === undefined || depth < 0) {
            console.log('Ad depth parameter required (0 = no simulated ad, 1+ = use backup player for given depth)');
            return;
        }
        postTwitchWorkerMessage('SimulateAds', depth);
    };
    window.allSegmentsAreAdSegments = () => {
        postTwitchWorkerMessage('AllSegmentsAreAdSegments');
    };
})();
`;
            
            (document.head || document.documentElement).appendChild(script);
            
            // For inline scripts, remove immediately
            // For external scripts, keep until loaded
            if (!script.src) {
                script.remove();
            }
            
            vaftInitialized = true;
            console.log('[ReYohoho] VAFT injected into page context');
        } catch (e) {
            console.error('[ReYohoho] Error injecting VAFT:', e);
        }
    }

    // CRITICAL: Inject VAFT synchronously BEFORE page loads if enabled
    // This must happen before Twitch creates its Workers
    if (isVaftEnabledSync()) {
        vaftEnabled = true;
        injectVAFT();
    }

    // Load settings
    async function loadSettings() {
        try {
            const result = await storageAdapter.get(['extensionEnabled', 'vaftEnabled', 'ircProxyEnabled', 'hideAudioOnlyEnabled', 'proxyProvider', 'panelCompact', 'playbackNoteDismissed', 'stableLiveEnabled']);
            proxyProviderId = getProxyProvider(result.proxyProvider).id;
            panelCompact = result.panelCompact === true;
            playbackNoteDismissed = result.playbackNoteDismissed === true;
            
            if (typeof result.extensionEnabled === 'boolean') {
                extensionEnabled = result.extensionEnabled;
                saveExtensionToLocalStorage(extensionEnabled);
            } else {
                extensionEnabled = isExtensionEnabledSync();
            }
            
            const previousStableLive = isStableLiveEnabledSync();
            stableLiveEnabled = typeof result.stableLiveEnabled === 'boolean' ? result.stableLiveEnabled : previousStableLive;
            // Mirror every document_start flag before the one-time reload.
            const stableLiveNeedsReload = saveStableLiveToLocalStorage(stableLiveEnabled)
                && extensionEnabled && stableLiveEnabled !== previousStableLive;

            if (typeof result.vaftEnabled === 'boolean') {
                vaftEnabled = result.vaftEnabled;
                // Sync to localStorage for next page load
                saveVaftToLocalStorage(vaftEnabled);
                // Inject if enabled and not yet injected
                if (vaftEnabled && !vaftInitialized && !stableLiveNeedsReload) {
                    injectVAFT();
                }
            }

            if (typeof result.ircProxyEnabled === 'boolean') {
                ircProxyEnabled = result.ircProxyEnabled;
                saveIrcProxyEnabledToLocalStorage(ircProxyEnabled);
            } else {
                ircProxyEnabled = isIrcProxyEnabledSync();
            }

            if (typeof result.hideAudioOnlyEnabled === 'boolean') {
                hideAudioOnlyEnabled = result.hideAudioOnlyEnabled;
                saveHideAudioOnlyToLocalStorage(hideAudioOnlyEnabled);
            } else {
                hideAudioOnlyEnabled = isHideAudioOnlyEnabledSync();
            }

            // Last known availability (refreshed by checkIrcProxyAvailability)
            ircProxyAvailable = isIrcProxyAvailableSync();
            if (stableLiveNeedsReload) {
                await diagnostics.flush('settings');
                location.reload();
                return;
            }

            console.log(`[ReYohoho] Loaded settings: enabled=${extensionEnabled}, vaft=${vaftEnabled}, ircProxy=${ircProxyEnabled} (available=${ircProxyAvailable}), hideAudioOnly=${hideAudioOnlyEnabled}`);
        } catch (e) {
            console.error('[ReYohoho] Error loading settings:', e);
        }
    }

    // Save extension enabled state
    async function saveExtensionEnabled(enabled) {
        extensionEnabled = enabled;
        try {
            await storageAdapter.set({ extensionEnabled: enabled });
            saveExtensionToLocalStorage(enabled);
            console.log(`[ReYohoho] Extension ${enabled ? 'enabled' : 'disabled'}`);
            
            // Notify background script
            if (isExtension && api) {
                api.runtime.sendMessage({ type: 'extensionToggle', enabled: enabled });
            }
            
            // Reload to apply changes
            diagnostics.recorder?.record('extension.toggle', { enabled });
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving extension state:', e);
        }
    }

    // Save VAFT state
    async function saveVaftEnabled(enabled) {
        vaftEnabled = enabled;
        try {
            await storageAdapter.set({ vaftEnabled: enabled });
            // Also save to localStorage for sync access on next page load
            saveVaftToLocalStorage(enabled);
            console.log(`[ReYohoho] VAFT ${enabled ? 'enabled' : 'disabled'}`);
            
            // Reload to apply changes (VAFT needs to be injected before page loads)
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving VAFT state:', e);
        }
    }

    async function saveStableLiveEnabled(enabled) {
        try {
            await storageAdapter.set({ stableLiveEnabled: enabled });
            saveStableLiveToLocalStorage(enabled);
            stableLiveEnabled = enabled;
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving stable live mode:', e);
        }
    }

    // Notify the MAIN-world WebSocket wrapper (irc-ws-proxy.js) that it
    // should close every tracked IRC socket so Twitch's chat client
    // reconnects and the new socket re-reads the proxy flags.
    //
    // Firefox isolates content-script objects with Xray vision: a plain
    // detail object created here is opaque to MAIN-world listeners and
    // throws "Permission denied to access property" when they try to
    // read it. `cloneInto(detail, window)` (Firefox-only helper) lifts
    // the object into the page compartment. Chromium and Tampermonkey
    // (with @grant none) don't expose `cloneInto` and don't need it.
    function dispatchIrcProxyDrop(reason) {
        try {
            const rawDetail = { reason: reason || 'state-change' };
            const detail = (typeof cloneInto === 'function')
                ? cloneInto(rawDetail, window)
                : rawDetail;
            window.dispatchEvent(new CustomEvent('reyohoho-irc-proxy-drop', { detail }));
        } catch (e) {
            console.error('[ReYohoho] Failed to dispatch IRC drop event:', e);
        }
    }

    // Save "hide audio_only" toggle. The proxy URL passed via background
    // (DNR/webRequest) bakes in the &hide_audio_only param, and the
    // userscript reads localStorage at script-load time. In all cases the
    // active player has already cached its master playlist, so we reload
    // to make Twitch refetch with the new flag.
    async function saveHideAudioOnlyEnabled(enabled) {
        hideAudioOnlyEnabled = enabled;
        try {
            await storageAdapter.set({ hideAudioOnlyEnabled: enabled });
            saveHideAudioOnlyToLocalStorage(enabled);
            console.log(`[ReYohoho] Hide audio_only ${enabled ? 'enabled' : 'disabled'}`);
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving hideAudioOnly state:', e);
        }
    }

    // Save the playlist server and reload so the player refetches its master.
    async function saveProxyProvider(id) {
        const provider = getProxyProvider(id);
        try {
            await storageAdapter.set({ proxyProvider: provider.id });
            if (isExtension && api) {
                // Wait for the background to rebuild its rules so the reload uses them.
                await api.runtime.sendMessage({ type: 'setProxyProvider', id: provider.id });
            } else {
                // The preference is shared; the live route is tab-local.
                localStorage.setItem('reyohoho_proxy_provider', JSON.stringify(provider));
                userscriptRoutes.save(provider);
            }
            console.log(`[ReYohoho] Playlist server: ${provider.id}`);
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving playlist server:', e);
        }
    }

    // The background owns network samples. Only presentation state and the
    // current page's queue live here. Old channel callbacks cannot paint a new tab.
    const currentChannel = () => channelFromUrl(location.href);
    let pickerChannel = null;
    let generation = 0, autoStarted = false, running = 0;
    let queue = [], applyTimer, lastRecovery = 0;
    let selectionRevision = 0;
    let scan = null;

    function providerState() {
        const current = PROXY_PROVIDERS.find(p => p.id === proxyStatus.live)
            || PROXY_PROVIDERS.find(p => p.base && p.base === proxyStatus.proxyUrl);
        return {
            id: proxyProviderId, checks: providerChecks, currentId: current?.id || null,
            scan, enabled: extensionEnabled,
            status: proxyStatus.status, channel: currentChannel(), directChannel: proxyStatus.directChannel
        };
    }

    function resetPicker(channel) {
        generation++;
        selectionRevision++;
        clearTimeout(applyTimer);
        pickerChannel = channel;
        autoStarted = false;
        scan = null;
        queue = [];
        for (const id of Object.keys(providerChecks)) delete providerChecks[id];
        updateProviderInPanels(providerState());
    }

    async function routeRequest(message) {
        if (isUserscript) return userscriptRoutes.handle(message);
        return api.runtime.sendMessage(message);
    }

    function ownChecksPending() {
        return scan?.pending.size && PROXY_PROVIDERS.some(p => p.base && scan.pending.has(p.id));
    }

    function reconsiderRoute() {
        if (!extensionEnabled || proxyProviderId !== 'auto' || !pickerChannel || proxyStatus.directChannel) return;
        const { currentId } = providerState();
        if (providerChecks[currentId]?.checking || ownChecksPending()) return;
        // Continue in pairs on network or playlist failures. A channel refused
        // by two independently reachable routes is likely offline.
        const own = PROXY_PROVIDERS.filter(p => p.base);
        const tested = own.map(p => providerChecks[p.id]).filter(Boolean);
        if (autoStarted && tested.length >= 2 && !tested.some(c => c.ok || c.checking)
            && tested.filter(c => c.stage === 'channel').length < 2) {
            const next = own.filter(p => !providerChecks[p.id]).slice(0, 2);
            if (next.length) { checkProviders(next); return; }
        }
        const channel = pickerChannel, epoch = generation;
        clearTimeout(applyTimer);
        applyTimer = setTimeout(async () => {
            if (epoch !== generation || currentChannel() !== channel || proxyProviderId !== 'auto' || ownChecksPending()) return;
            try {
                const base = await routeRequest({ type: 'applyChannelAuto', channel });
                if (epoch !== generation || currentChannel() !== channel || !extensionEnabled || proxyProviderId !== 'auto') return;
                selectionRevision++;
                if (PROXY_SERVERS.includes(base)) {
                    proxyStatus = { ...proxyStatus, proxyUrl: base, live: null, status: 'active' };
                    const winner = PROXY_PROVIDERS.find(p => p.base === base);
                    if (winner && !providerChecks[winner.id]) checkProviders([winner]);
                } else await fetchProxyStatus();
                updateProviderInPanels(providerState());
            } catch (_) { /* A closed or reloaded tab has no route to update. */ }
        }, 80);
    }

    async function runCheck({ provider, channel, epoch, force }) {
        try {
            if (epoch !== generation || currentChannel() !== channel) return;
            const result = await routeRequest({ type: 'measureProvider', id: provider.id, channel, force });
            if (epoch !== generation || currentChannel() !== channel) return;
            providerChecks[provider.id] = result || { ok: false, channel, stage: 'error' };
        } catch (_) {
            if (epoch === generation) providerChecks[provider.id] = { ok: false, channel, stage: 'error' };
        } finally {
            running--;
            if (epoch === generation && currentChannel() === channel) {
                const completed = scan?.pending.delete(provider.id) && !scan.pending.size;
                if (completed) scan.finishedAt = Date.now();
                updateProviderInPanels(providerState());
                if (provider.base) reconsiderRoute();
            }
            pumpChecks();
        }
    }

    function pumpChecks() {
        while (running < 3 && queue.length) {
            running++;
            void runCheck(queue.shift());
        }
    }

    function hasFreshCheck(id) {
        const sample = providerChecks[id];
        const now = Date.now();
        return sample?.expires > now && sample.recheckAt > now;
    }

    function checkProviders(list, force = false) {
        const channel = currentChannel();
        if (channel !== pickerChannel) resetPicker(channel);
        if (!extensionEnabled || proxyStatus.directChannel) return;
        for (const provider of list) {
            if (!provider || provider.id === 'auto' || providerChecks[provider.id]?.checking) continue;
            if (!force && hasFreshCheck(provider.id)) continue;
            providerChecks[provider.id] = { checking: true, channel };
            queue.push({ provider, channel, epoch: generation, force });
        }
        updateProviderInPanels(providerState());
        pumpChecks();
    }

    function scanProviders(manual = false) {
        const channel = currentChannel();
        if (channel !== pickerChannel) resetPicker(channel);
        if (scan?.pending.size || !extensionEnabled || proxyStatus.directChannel) return;
        const list = PROXY_PROVIDERS.filter(p => p.id !== 'auto');
        const pending = list.filter(p => manual || !hasFreshCheck(p.id));
        if (!pending.length) return;
        clearTimeout(applyTimer);
        scan = { pending: new Set(pending.map(p => p.id)), total: list.length };
        checkProviders(pending, manual ? 'manual' : false);
    }

    function checkCurrentProvider() {
        const state = providerState();
        const id = state.id === 'auto' ? state.currentId : state.id;
        if (id) checkProviders([getProxyProvider(id)]);
    }

    function checkChannel(recovery = false) {
        const channel = currentChannel();
        if (channel !== pickerChannel) resetPicker(channel);
        if (!channel || !extensionEnabled || proxyProviderId !== 'auto' || proxyStatus.directChannel
            || proxyStatus.status !== 'active' || (autoStarted && !recovery)) return;
        const current = PROXY_PROVIDERS.find(p => p.base && p.base === proxyStatus.proxyUrl);
        if (!current || proxyStatus.live) return;
        autoStarted = true;
        const spare = PROXY_PROVIDERS.find(p => p.base && p !== current && p.base === proxyStatus.suggested)
            || PROXY_PROVIDERS.find(p => p.base && p !== current && p.base !== DDG_RELAY);
        checkProviders([current, spare], recovery);
    }

    // Only the player's existing recovery signal triggers an out-of-cycle
    // check. Do not equate every buffering event with a failed proxy.
    window.addEventListener('rte-diagnostic', event => {
        if (proxyProviderId !== 'auto' || typeof event.detail !== 'string'
            || !event.detail.includes('recovery.reload') || Date.now() - lastRecovery < 30000) return;
        try {
            const entry = JSON.parse(event.detail);
            if (entry.type !== 'recovery.reload' || entry.data?.source !== 'watchdog') return;
            lastRecovery = Date.now();
            checkChannel(true);
        } catch (_) {}
    });

    // Save IRC proxy state. No reload needed: the wrapper picks up the
    // new flag on the next WebSocket construction, and we drop the
    // active socket(s) here so reconnect happens immediately.
    async function saveIrcProxyEnabled(enabled) {
        ircProxyEnabled = enabled;
        try {
            await storageAdapter.set({ ircProxyEnabled: enabled });
            saveIrcProxyEnabledToLocalStorage(enabled);
            console.log(`[ReYohoho] IRC proxy ${enabled ? 'enabled' : 'disabled'}`);
            dispatchIrcProxyDrop(enabled ? 'toggle-on' : 'toggle-off');
            updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
        } catch (e) {
            console.error('[ReYohoho] Error saving IRC proxy state:', e);
        }
    }

    // Probe the IRC proxy host with a HEAD request. We use no-cors because
    // the upstream doesn't return CORS headers; an opaque success response
    // is enough to know the host is reachable, and any network failure
    // (DNS, TLS, timeout) flips the cached availability flag to false so
    // active sockets get dropped and Twitch reconnects via direct.
    async function checkIrcProxyAvailability() {
        const probeUrl = (typeof IRC_PROXY_HOST !== 'undefined' ? IRC_PROXY_HOST : 'https://ext.rte.net.ru:8443') + '/https://google.com';
        const timeoutMs = typeof IRC_PROXY_CHECK_TIMEOUT !== 'undefined' ? IRC_PROXY_CHECK_TIMEOUT : 3000;

        let available = false;
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            await fetch(probeUrl, {
                method: 'HEAD',
                mode: 'no-cors',
                cache: 'no-store',
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            available = true;
        } catch (e) {
            available = false;
            console.warn('[ReYohoho] IRC proxy host unreachable, falling back to direct:', e.name || e.message);
        }

        const previous = ircProxyAvailable;
        ircProxyAvailable = available;
        saveIrcProxyAvailableToLocalStorage(available);

        if (available !== previous) {
            console.log(`[ReYohoho] IRC proxy availability changed: ${available ? 'reachable' : 'unreachable'}`);
            // Only drop sockets when the user wants the proxy on; otherwise
            // they're already on the correct (direct) route.
            if (ircProxyEnabled) {
                dispatchIrcProxyDrop(available ? 'available' : 'unavailable');
            }
        }
        return available;
    }

    function setPlaybackNoteDismissed(hidden) {
        playbackNoteDismissed = hidden;
        document.querySelectorAll('.reyohoho-playback-note').forEach(note => { note.hidden = hidden; });
    }

    if (isUserscript) {
        window.addEventListener('storage', event => {
            if (event.key === 'reyohoho_playbackNoteDismissed') setPlaybackNoteDismissed(event.newValue === 'true');
        });
    }

    // UI Callbacks
    const callbacks = {
        get playbackNoteDismissed() { return playbackNoteDismissed; },
        async onDismissPlaybackNote() {
            setPlaybackNoteDismissed(true);
            try { await storageAdapter.set({ playbackNoteDismissed: true }); }
            catch (_) { console.warn('[ReYohoho] Could not save the dismissed playback notice'); }
        },
        get panelCompact() { return panelCompact; },
        onPanelCompactChange(compact) {
            panelCompact = compact;
            storageAdapter.set({ panelCompact }).catch(e => console.warn('[ReYohoho] Could not save panel layout:', e));
        },
        onExtensionToggle: saveExtensionEnabled,
        onVaftToggle: saveVaftEnabled,
        onStableLiveToggle: saveStableLiveEnabled,
        onIrcProxyToggle: saveIrcProxyEnabled,
        onHideAudioOnlyToggle: saveHideAudioOnlyEnabled,
        onProviderChange: saveProxyProvider,
        onProviderCheck: scanProviders,
        onPanelShown: checkCurrentProvider,
        getDiagnosticId: () => diagnostics.getId?.(),
        getProviderState: providerState
    };

    function publishProxyCheck() {
        let check = proxyStatus.check;
        if (check?.proxy && proxyStatus.proxyUrl && check.proxy !== proxyStatus.proxyUrl) return;
        if (proxyStatus.status === 'disabled') {
            check = { ...check, attempt: check?.attempt || createDiagnosticId(), observe: true, status: 'disabled', at: Date.now() };
        }
        if (check?.observe && check.status !== 'checking') {
            window.dispatchEvent(new CustomEvent('rte-proxy-check', { detail: JSON.stringify(check) }));
        }
    }

    // Get proxy status from background script (extensions)
    async function fetchProxyStatus() {
        const channel = currentChannel(), revision = selectionRevision;
        try {
            const response = isUserscript ? userscriptRoutes.status(channel)
                : await api.runtime.sendMessage({ type: 'getProxyStatus', channel });
            if (channel !== currentChannel() || revision !== selectionRevision) return;
            if (response?.accountRevision != null && proxyStatus.accountRevision != null
                && response.accountRevision !== proxyStatus.accountRevision) resetPicker(channel);
            proxyStatus = { status: 'unknown', ...response };
            publishProxyCheck();
            checkChannel();
        } catch (_) {
            if (revision === selectionRevision) proxyStatus = { status: 'unknown' };
        }
    }

    // Build the snapshot of IRC-proxy state that the UI panel renders.
    function ircProxyState() {
        return { enabled: ircProxyEnabled, available: ircProxyAvailable };
    }

    // Live snapshot used by the MutationObserver to render the panel
    // against current state instead of values captured at initUI() time.
    // Critical for toggles that don't reload the page (e.g. IRC proxy):
    // without this, closing and reopening the Twitch settings menu after
    // a toggle would re-render the panel with the pre-toggle state.
    function getCurrentUIState() {
        return {
            extensionEnabled,
            vaftEnabled,
            proxyStatus,
            callbacks,
            ircProxy: ircProxyState(),
            hideAudioOnly: hideAudioOnlyEnabled,
            tubernetAdEnabled,
            stableLive: stableLiveEnabled
        };
    }

    // Initialize UI injection
    function initUI() {
        // Start observer for settings menu
        startObserver(getCurrentUIState);
        
        // Periodic check
        setInterval(async () => {
            const channel = currentChannel();
            if (channel !== pickerChannel) {
                resetPicker(channel);
                if (isUserscript) userscriptRoutes.leave();
                await fetchProxyStatus();
                if (channel === currentChannel() && document.querySelector('.reyohoho-server-picker:not([hidden])')) {
                    scanProviders();
                }
            } else if (channel && !autoStarted && proxyProviderId === 'auto' && proxyStatus.status === 'checking') {
                void fetchProxyStatus();
            }
            tryInjectSettings(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
        }, 500);
        
        // Periodic status update
        setInterval(async () => {
            await fetchProxyStatus();
            updateProxyStatusInPanels(proxyStatus, ircProxyState());
            updateProviderInPanels(providerState());
        }, 5000);

        // Resolve the Tubernet sponsor gate once on load. Fail-closed: only an
        // explicit ad_enabled=true reveals the sponsor block; timeout/error/false
        // keeps it hidden.
        refreshTubernetAdEnabled();

        // Periodic IRC proxy availability probe. Runs once immediately so
        // the cached flag reflects current reality on a fresh page load.
        const ircInterval = typeof IRC_PROXY_CHECK_INTERVAL !== 'undefined' ? IRC_PROXY_CHECK_INTERVAL : 30000;
        checkIrcProxyAvailability().then(() => {
            updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
        });
        setInterval(async () => {
            await checkIrcProxyAvailability();
            updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
        }, ircInterval);
    }

    // Ask the backend whether the Tubernet sponsor block should be shown and
    // push the result into any live panels.
    async function refreshTubernetAdEnabled() {
        try {
            tubernetAdEnabled = await fetchTubernetAdEnabled();
        } catch (e) {
            tubernetAdEnabled = false;
        }
        updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
    }

    // Listen for storage changes (extensions)
    if (isExtension && api && api.storage && api.storage.onChanged) {
        api.storage.onChanged.addListener((changes, namespace) => {
            if (namespace === 'local') {
                if (changes.proxyProvider) {
                    proxyProviderId = getProxyProvider(changes.proxyProvider.newValue).id;
                    resetPicker(currentChannel());
                }
                if (changes.playbackNoteDismissed) {
                    setPlaybackNoteDismissed(changes.playbackNoteDismissed.newValue === true);
                }
                if (changes.panelCompact) {
                    panelCompact = changes.panelCompact.newValue === true;
                    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => setPanelCompact(panel, panelCompact));
                }
                if (changes.extensionEnabled) {
                    extensionEnabled = changes.extensionEnabled.newValue !== false;
                    resetPicker(currentChannel());
                    saveExtensionToLocalStorage(extensionEnabled);
                    updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
                }
                if (changes.vaftEnabled) {
                    vaftEnabled = changes.vaftEnabled.newValue === true;
                    saveVaftToLocalStorage(vaftEnabled);
                    updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
                }
                if (changes.ircProxyEnabled) {
                    ircProxyEnabled = changes.ircProxyEnabled.newValue;
                    saveIrcProxyEnabledToLocalStorage(ircProxyEnabled);
                    // Mirror the local toggle path so other tabs also drop
                    // their active IRC sockets and reconnect via the new
                    // route without requiring a manual reload.
                    dispatchIrcProxyDrop(ircProxyEnabled ? 'toggle-on-sync' : 'toggle-off-sync');
                    updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
                }
                if (changes.stableLiveEnabled) {
                    stableLiveEnabled = changes.stableLiveEnabled.newValue === true;
                    saveStableLiveToLocalStorage(stableLiveEnabled);
                    updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
                }
                if (changes.hideAudioOnlyEnabled) {
                    hideAudioOnlyEnabled = changes.hideAudioOnlyEnabled.newValue;
                    saveHideAudioOnlyToLocalStorage(hideAudioOnlyEnabled);
                    updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxyState(), hideAudioOnlyEnabled, tubernetAdEnabled, stableLiveEnabled);
                }
            }
        });
    }

    // Main initialization
    async function init() {
        await loadSettings();
        await fetchProxyStatus();
        
        // Initialize UI
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initUI);
        } else {
            initUI();
        }
        
        console.log('[ReYohoho] Content script initialized');
    }

    init();
})();

})();
