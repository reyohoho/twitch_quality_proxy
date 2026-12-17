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

try { installDiagnosticHooks('main', false);
globalThis.__rteDiagnostics.record('bootstrap', { version: '2.8.21', platform: 'extension' });
} catch (error) { console.warn('[ReYohoho] Diagnostics bootstrap unavailable:', error.name); }
