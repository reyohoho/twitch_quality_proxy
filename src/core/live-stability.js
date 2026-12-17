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

// Export for different environments
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createStableLiveFetch };
}
