// ==UserScript==
// @name         ReYohoho Twitch Proxy + VAFT
// @namespace    https://github.com/reyohoho
// @version      2.4.5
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
