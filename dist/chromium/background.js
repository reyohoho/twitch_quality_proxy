// ============================================
// ReYohoho Twitch Proxy - Chromium Background Script (MV3)
// ============================================

// ============================================
// ReYohoho Twitch Proxy - Constants
// ============================================

const VERSION = '2.8.11';
const PROXY_SERVERS = [
    "https://proxy4.rte.net.ru/",
    "https://proxy7.rte.net.ru/",
    "https://proxy5.rte.net.ru/",
    "https://proxy6.rte.net.ru/"
];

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
        return { id, label: id, base };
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

// ReYohoho servers to try, the picked one first.
function proxyServersFor(provider, lastAvailableProxy) {
    const preferred = provider?.base || (provider?.id === 'auto' && PROXY_SERVERS.includes(lastAvailableProxy) ? lastAvailableProxy : null);
    return preferred ? [preferred, ...PROXY_SERVERS.filter(s => s !== preferred)] : PROXY_SERVERS;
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
// even when the origin is dead). The user's token goes to ReYohoho servers
// only (in a header, out of URLs and logs), as playback sends it there.
// Resolves { ok, ms, country, quality } or { ok: false, code }.
async function checkProxyProvider(provider, channel = PROVIDER_CHECK_CHANNEL, authToken = '', signal) {
    const url = provider.live
        ? provider.live.replace('{channel}', channel)
        : provider.base + 'https://usher.ttvnw.net/api/channel/hls/' + channel + '.m3u8?allow_source=true&allow_audio_only=true&fast_bread=true';
    const headers = authToken && provider.base ? { 'X-Auth-Token': authToken } : {};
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
        const res = await pageFetch(url, { cache: 'no-store', headers, signal: ctrl.signal });
        const text = res.ok ? await res.text() : '';
        if (!text.startsWith('#EXTM3U')) return { ok: false, code: res.status };
        // v2 master: "USER-COUNTRY",VALUE="NL"; v1: USER-COUNTRY="NL"
        const m = text.match(/USER-COUNTRY(?:",VALUE=|=)"([A-Z]{2})"/);
        return { ok: true, ms: Date.now() - started, country: m ? m[1] : null, quality: maxQualityOf(text) };
    } catch (e) {
        return { ok: false, code: signal?.aborted ? 'cancelled' : 0 };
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
    try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), TUBERNET_AD_FETCH_TIMEOUT);
        const res = await fetch(TUBERNET_AD_ENABLED_URL, {
            method: 'GET',
            cache: 'no-store',
            mode: 'cors',
            signal: ctrl.signal
        });
        clearTimeout(tid);
        if (!res.ok) {
            console.warn(`[ReYohoho] tubernet ad-enabled -> HTTP ${res.status}`);
            return false;
        }
        const data = await res.json();
        return data && data.ad_enabled === true;
    } catch (e) {
        console.warn('[ReYohoho] tubernet ad-enabled fetch failed:', e.name || e.message);
        return false;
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

function extractTwitchChannelFromUsherUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const m = url.match(/usher\.ttvnw\.net\/api\/(?:v[12]\/)?channel\/hls\/([^\/.?&#]+)\.m3u8/i);
    return m ? m[1].toLowerCase() : null;
}

async function fetchRussiaOnlyChannels(servers) {
    if (!Array.isArray(servers) || servers.length === 0) return null;
    for (const base of servers) {
        const url = String(base || '').replace(/\/?$/, '/') + RUSSIA_ONLY_ENDPOINT_PATH;
        try {
            const ctrl = new AbortController();
            const tid = setTimeout(() => ctrl.abort(), RUSSIA_ONLY_FETCH_TIMEOUT);
            const res = await fetch(url, {
                method: 'GET',
                cache: 'no-store',
                mode: 'cors',
                signal: ctrl.signal
            });
            clearTimeout(tid);
            if (!res.ok) {
                console.warn(`[ReYohoho] russia-only fetch ${url} -> HTTP ${res.status}`);
                continue;
            }
            const data = await res.json();
            if (data && Array.isArray(data.channels)) {
                return data.channels
                    .map(c => String(c || '').toLowerCase().trim())
                    .filter(c => c.length > 0);
            }
            console.warn(`[ReYohoho] russia-only fetch ${url}: invalid response shape`);
        } catch (e) {
            console.warn(`[ReYohoho] russia-only fetch ${url} failed:`, e.name || e.message);
        }
    }
    return null;
}

// IRC chat WebSocket proxy
const IRC_PROXY_HOST = 'https://ext.rte.net.ru:8443';
const IRC_PROXY_TARGET_URL = 'wss://ext.rte.net.ru:8443/tw-irc-proxy';
const IRC_PROXY_SOURCE_PREFIX = 'wss://irc-ws.chat.twitch.tv';
const IRC_PROXY_CHECK_INTERVAL = 30000; // 30 seconds
const IRC_PROXY_CHECK_TIMEOUT = 3000;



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
            || url.hostname.endsWith('.ttvnw.net') || url.hostname.endsWith('.rte.net.ru')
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



// Shared background diagnostics for Chromium MV3 and Firefox MV2.
(function startBackgroundDiagnostics() {
    const api = typeof browser !== 'undefined' ? browser : chrome;
    const recorder = createDiagnosticRecorder('background');
    globalThis.__rteDiagnostics = recorder;
    recorder.captureConsole();
    const delivery = createDiagnosticsDelivery(api.storage.local, fetch.bind(globalThis), DIAGNOSTICS_ENDPOINTS);
    const tabs = new Map(), requests = new Map();
    function tabRecorder(tabId) {
        if (!tabs.has(tabId)) {
            if (tabs.size >= 64) tabs.delete(tabs.keys().next().value);
            tabs.set(tabId, { recorder: createDiagnosticRecorder('webRequest'), counts: new Map() });
        }
        return tabs.get(tabId);
    }
    function observe(details, error) {
        const start = requests.get(details.requestId);
        requests.delete(details.requestId);
        if (details.tabId < 0) return;
        const url = diagnosticNetworkUrl(details.url);
        if (!url) return;
        const tab = tabRecorder(details.tabId);
        const data = { ...url, status: details.statusCode, error, ms: start ? Math.max(0, Math.round(details.timeStamp - start.at)) : null,
            type: details.type, fromCache: details.fromCache, remoteIp: details.ip };
        const key = url.host + ':' + url.kind + ':' + (error || details.statusCode);
        if (!tab.counts.has(key) && tab.counts.size < 64) tab.counts.set(key, { host: url.host, kind: url.kind, status: details.statusCode, error, count: 0, totalMs: 0, maxMs: 0 });
        const count = tab.counts.get(key);
        if (count) { count.count++; count.totalMs += data.ms || 0; count.maxMs = Math.max(count.maxMs, data.ms || 0); }
        if (error || details.statusCode >= 400 || url.kind === 'master' || data.ms > 2000) tab.recorder.record(error || details.statusCode >= 400 ? 'network.error' : 'network.request', data);
    }
    // Keep the existing host grants: adding CDN hosts here must not expand update permissions.
    const filter = { urls: ['https://*.twitch.tv/*', 'https://usher.ttvnw.net/*', 'https://ext.rte.net.ru/*'] };
    api.webRequest.onBeforeRequest.addListener(details => {
        if (details.tabId < 0 || !diagnosticNetworkUrl(details.url)) return;
        if (requests.size >= 2048) requests.delete(requests.keys().next().value);
        requests.set(details.requestId, { at: details.timeStamp });
    }, filter);
    api.webRequest.onCompleted.addListener(details => observe(details), filter);
    api.webRequest.onErrorOccurred.addListener(details => observe(details, details.error), filter);
    api.webRequest.onBeforeRedirect.addListener(details => {
        if (details.tabId < 0 || !diagnosticNetworkUrl(details.url)) return;
        tabRecorder(details.tabId).recorder.record('network.redirect', { from: diagnosticNetworkUrl(details.url), to: diagnosticNetworkUrl(details.redirectUrl), status: details.statusCode });
    }, filter);
    if (api.tabs?.onRemoved) api.tabs.onRemoved.addListener(tabId => tabs.delete(tabId));
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (!['diagnosticReport', 'getDiagnosticId'].includes(message?.type)) return false;
        (async () => {
            let restoreNetwork;
            try {
                if (sender.id !== api.runtime.id || !/^https:\/\/(?:[^/]+\.)?twitch\.tv\//.test(sender.url || '') || !sender.tab) throw new Error('Invalid diagnostic sender');
                if (message.type === 'getDiagnosticId') {
                    sendResponse({ installationId: await delivery.getInstallationId() });
                    return;
                }
                const report = message.report;
                if (!report || report.schema !== 1 || !/^[\da-f-]{36}$/i.test(report.id) || !/^[\da-f-]{36}$/i.test(report.sessionId)
                    || !Array.isArray(report.events) || report.events.length > 128 || typeof report.version !== 'string'
                    || !Number.isFinite(report.createdAt) || Math.abs(Date.now() - report.createdAt) > 86400000
                    || JSON.stringify(report).length > 65536) throw new Error('Invalid diagnostic payload');
                const tab = tabs.get(sender.tab.id);
                const contentEvents = report.events.slice(-64).map(event => ({ at: event.at, source: String(event.source).slice(0, 40), type: String(event.type).slice(0, 60), data: recorder.clean(event.data) }));
                const networkEvents = tab ? tab.recorder.events.splice(0) : [];
                const counts = tab ? tab.counts : new Map();
                if (tab) {
                    // New requests must enter a separate batch while storage is pending.
                    tab.counts = new Map();
                    restoreNetwork = () => {
                        tab.recorder.events.unshift(...networkEvents);
                        tab.recorder.events.splice(0, Math.max(0, tab.recorder.events.length - 128));
                        for (const [key, old] of counts) {
                            const current = tab.counts.get(key);
                            if (current) {
                                current.count += old.count;
                                current.totalMs += old.totalMs;
                                current.maxMs = Math.max(current.maxMs, old.maxMs);
                            } else if (tab.counts.size < 64) tab.counts.set(key, old);
                        }
                    };
                }
                const events = [...contentEvents, ...networkEvents.slice(-40), ...recorder.events.slice(-16)];
                if (counts.size) events.push({ at: Date.now(), source: 'webRequest', type: 'network.summary', data: [...counts.values()] });
                events.sort((a, b) => a.at - b.at);
                const context = recorder.clean({ ...report.context, sessionAccess: recorder.sessionAccess || null, backgroundVersion: api.runtime.getManifest().version, networkCoverage: 'webRequest', networkSummary: 'since-last-accepted-report' });
                const safe = { ...report, version: report.version.slice(0, 40), reason: String(report.reason).slice(0, 40),
                    platform: api.runtime.getURL('').startsWith('moz-extension:') ? 'firefox' : 'chromium', context, events: events.slice(-128) };
                while (new TextEncoder().encode(JSON.stringify(safe)).length > 62000 && safe.events.length) safe.events.shift();
                const accepted = await delivery.enqueue(safe);
                if (!accepted) restoreNetwork?.();
                restoreNetwork = null;
                sendResponse({ accepted });
                if (accepted) delivery.drain().catch(() => {});
            } catch (_) { restoreNetwork?.(); sendResponse({ accepted: false }); }
        })();
        return true;
    });
    if (typeof addEventListener === 'function') {
        addEventListener('error', event => recorder.record('javascript.error', { message: event.message, error: event.error }));
        addEventListener('unhandledrejection', event => recorder.record('javascript.rejection', event.reason));
    }
    // Alarms survive MV3 worker suspension; persisted report keys survive browser restarts.
    api.alarms.onAlarm.addListener(alarm => {
        if (alarm.name !== 'rte-diagnostics-retry') return;
        for (const [id, request] of requests) if (Date.now() - request.at > 120000) requests.delete(id);
        delivery.drain().catch(() => {});
    });
    (async () => {
        await api.alarms.create('rte-diagnostics-retry', { periodInMinutes: 1 });
        await delivery.drain();
    })().catch(() => {});
})();


let proxyCheckInProgress = false;
let lastCheckTime = 0;
let currentProxyUrl = null;
let lastAvailableProxy = null;
let proxyStatus = 'unknown';
let rulesActive = false;
let extensionEnabled = true;
let hideAudioOnlyEnabled = false;
let proxyProvider = getProxyProvider('auto');
// Third-party provider serving live playlists now (findLiveProvider), or null.
let liveProvider = null;

let russiaOnlyChannelsSet = new Set();
let lastRussiaOnlyRefreshAt = 0;
let russiaOnlyRefreshInProgress = false;

// Load extension enabled state
async function loadExtensionState() {
    try {
        const result = await chrome.storage.local.get(['extensionEnabled', 'hideAudioOnlyEnabled', 'proxyProvider', 'lastAvailableProxy']);
        if (typeof result.extensionEnabled === 'boolean') {
            extensionEnabled = result.extensionEnabled;
        }
        if (typeof result.hideAudioOnlyEnabled === 'boolean') {
            hideAudioOnlyEnabled = result.hideAudioOnlyEnabled;
        }
        proxyProvider = getProxyProvider(result.proxyProvider);
        lastAvailableProxy = PROXY_SERVERS.includes(result.lastAvailableProxy) ? result.lastAvailableProxy : null;
        console.log(`[ReYohoho] Extension enabled: ${extensionEnabled}, hideAudioOnly: ${hideAudioOnlyEnabled}, provider: ${proxyProvider.id}`);
    } catch (e) {
        console.error('[ReYohoho] Error loading extension state:', e);
    }
}

function setsEqual(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
}

async function loadRussiaOnlyFromCache() {
    try {
        const r = await chrome.storage.local.get([RUSSIA_ONLY_STORAGE_KEY]);
        const cached = r[RUSSIA_ONLY_STORAGE_KEY];
        if (Array.isArray(cached)) {
            russiaOnlyChannelsSet = new Set(cached.map(c => String(c).toLowerCase()));
            console.log(`[ReYohoho] russia-only loaded from cache: ${russiaOnlyChannelsSet.size}`);
        }
    } catch (e) {
        console.warn('[ReYohoho] Error loading russia-only cache:', e);
    }
}

async function refreshRussiaOnlyChannels() {
    if (russiaOnlyRefreshInProgress) return false;
    russiaOnlyRefreshInProgress = true;
    try {
        const list = await fetchRussiaOnlyChannels(PROXY_SERVERS);
        // Update timestamp regardless of success: avoids hammering dead servers
        // on every navigation when the backend is unreachable.
        lastRussiaOnlyRefreshAt = Date.now();
        if (!list) {
            console.warn('[ReYohoho] russia-only refresh: no servers responded, keeping current list');
            return false;
        }
        const next = new Set(list);
        const changed = !setsEqual(next, russiaOnlyChannelsSet);
        russiaOnlyChannelsSet = next;
        try {
            await chrome.storage.local.set({ [RUSSIA_ONLY_STORAGE_KEY]: list });
        } catch (e) {
            console.warn('[ReYohoho] Error saving russia-only cache:', e);
        }
        console.log(`[ReYohoho] russia-only refreshed from backend: ${next.size} channels${changed ? ' (changed)' : ''}`);
        if (changed && extensionEnabled && rulesActive) {
            // Пересобираем DNR-правила: alternation в allow-rule изменился.
            await updateProxyRules(true, currentProxyUrl);
        }
        return changed;
    } finally {
        russiaOnlyRefreshInProgress = false;
    }
}

function maybeRefreshRussiaOnly() {
    if (Date.now() - lastRussiaOnlyRefreshAt < RUSSIA_ONLY_FETCH_INTERVAL) return;
    refreshRussiaOnlyChannels().catch(e =>
        console.warn('[ReYohoho] russia-only opportunistic refresh failed:', e)
    );
}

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
async function checkSingleProxy(proxyUrl, timeout = PROXY_CHECK_TIMEOUT, signal) {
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
        const status = response.ok ? await response.json() : null;
        if (selectionAborted) return false;

        const load = status && status.overload;
        // 90%: a sample at the cap misses the 503s right after it, the cap is hit in bursts.
        const overloaded = !!load && load.inflight >= load.maxInflight * 0.9;
        const isAvailable = !!status && !overloaded;
        console.log(`[ReYohoho] Proxy ${proxyUrl} status: ${isAvailable ? "Available" : "Unavailable"} (${response.status}${load ? `, inflight ${load.inflight}/${load.maxInflight}` : ""})`);
        return isAvailable;
    } catch (error) {
        if (selectionAborted) return false;
        console.error(`[ReYohoho] Proxy ${proxyUrl} check failed:`, error.name, error.message);
        return false;
    } finally {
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

// Staggered to avoid starting spares when the preferred server answers quickly;
// the first usable one in `servers` order still wins.
async function findAvailableProxy(servers = PROXY_SERVERS, onResult) {
    console.log("[ReYohoho] Starting search for available proxy...");

    const scheduled = staggeredChecks(servers, (server, signal) => checkSingleProxy(server, PROXY_CHECK_TIMEOUT, signal));
    let selected = null;
    let failed = 0;
    try {
        for (let i = 0; i < servers.length; i++) {
            if (await scheduled.checks[i]) {
                selected = servers[i];
                console.log(`[ReYohoho] Found available proxy: ${selected}`);
                return selected;
            }
            failed++;
        }

        console.warn("[ReYohoho] No available proxy found");
        return null;
    } finally {
        scheduled.cancel();
        try { onResult?.({ selected, failed }); } catch (_) {}
    }
}

// Third-party provider for live playlists: the picked one while it answers,
// any of them (picked first) when no ReYohoho server is usable. null = the
// ReYohoho server takes live too, or with none, Twitch directly.
// Drops don't count through them: they build the master with their own token.
async function findLiveProvider(picked, reyohohoBase) {
    const order = PROXY_PROVIDERS
        .filter((p) => p.live && (p === picked || !reyohohoBase))
        .sort((a, b) => (b === picked) - (a === picked));
    const scheduled = staggeredChecks(order, (provider, signal) => checkProxyProvider(provider, undefined, '', signal));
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




let proxyRulesUpdate = Promise.resolve();
async function updateProxyRules(enable, proxyUrl) {
    const previous = proxyRulesUpdate;
    let release;
    proxyRulesUpdate = new Promise(resolve => { release = resolve; });
    await previous;
    try {
        return await replaceProxyRules(enable, proxyUrl);
    } finally { release(); }
}

async function replaceProxyRules(enable, proxyUrl) {
    try {
        const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
        const existingRuleIds = existingRules.map((rule) => rule.id);

        if (enable && extensionEnabled && (proxyUrl || liveProvider)) {
            let authParam = "";

            try {
                const cookie = await getTwitchAuthCookie(chrome.cookies, chrome.permissions);
                if (cookie && cookie.value) {
                    authParam = "&auth=" + cookie.value;
                    console.log("[ReYohoho] Auth token retrieved");
                }
            } catch (error) {
                console.error("[ReYohoho] Error retrieving auth token:", error);
            }

            // usher.ttvnw.net URLs always carry a query string (token, sig,
            // ...), so an extra "&hide_audio_only=true" is always safe to
            // append. The proxy reads it before forwarding to Twitch and
            // strips audio_only entries from the master playlist.
            const hideAudioOnlyParam = hideAudioOnlyEnabled ? "&hide_audio_only=true" : "";

            const rules = [];
            if (proxyUrl) {
                rules.push({
                    id: 1,
                    priority: 1,
                    action: {
                        type: "redirect",
                        redirect: {
                            regexSubstitution: proxyUrl + "\\0" + authParam + hideAudioOnlyParam,
                        },
                    },
                    condition: {
                        initiatorDomains: ["twitch.tv"],
                        regexFilter: "^https://usher\\.ttvnw\\.net/.*",
                        resourceTypes: ["xmlhttprequest", "media"]
                    }
                });
            }
            // Third-party provider: live playlists only, rebuilt from the
            // channel (no token or query of the user leaves for them).
            if (liveProvider) {
                rules.push({
                    id: 2,
                    priority: 2,
                    action: {
                        type: "redirect",
                        redirect: { regexSubstitution: liveProvider.live.replace('{channel}', '\\1') },
                    },
                    condition: {
                        initiatorDomains: ["twitch.tv"],
                        regexFilter: "^https://usher\\.ttvnw\\.net/api/(?:v2/)?channel/hls/([^/?]+)\\.m3u8.*$",
                        resourceTypes: ["xmlhttprequest", "media"]
                    }
                });
            }

            const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const russiaOnlyArr = Array.from(russiaOnlyChannelsSet);
            const RUSSIA_ONLY_RULE_ID_BASE = 100;
            russiaOnlyArr.forEach((channel, idx) => {
                rules.push({
                    id: RUSSIA_ONLY_RULE_ID_BASE + idx,
                    priority: 100,
                    action: { type: "allow" },
                    condition: {
                        initiatorDomains: ["twitch.tv"],
                        regexFilter: `^https://usher\\.ttvnw\\.net/api/(?:v[12]/)?channel/hls/${escapeRegex(channel)}\\.m3u8`,
                        resourceTypes: ["xmlhttprequest", "media"]
                    }
                });
            });

            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: existingRuleIds,
                addRules: rules,
            });
            rulesActive = true;
            proxyStatus = extensionEnabled ? 'active' : 'disabled';
            console.log(`[ReYohoho] Proxy rules enabled with ${proxyUrl} (provider=${proxyProvider.id}, live=${liveProvider && liveProvider.id}, hideAudioOnly=${hideAudioOnlyEnabled}, russiaOnlyAllowed=${russiaOnlyArr.length})`);
        } else {
            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: existingRuleIds,
            });
            rulesActive = false;
            console.log("[ReYohoho] Proxy rules disabled");
        }
        return true;
    } catch (error) {
        proxyStatus = 'error';
        lastCheckTime = 0;
        console.error("[ReYohoho] Error updating proxy rules:", error);
        return false;
    }
}

async function checkAndUpdateProxy() {
    // Disabling must clear the route even while an earlier probe is still running.
    if (!extensionEnabled) {
        proxyStatus = 'disabled';
        await updateProxyRules(false, null);
        return;
    }
    if (proxyCheckInProgress) return;

    // Opportunistic refresh of the russia-only channel list. Runs in background
    // (no await) and is rate-limited internally, so it never blocks proxy
    // selection. Replaces the previous chrome.alarms-based periodic refresh.
    maybeRefreshRussiaOnly();

    const now = Date.now();
    if (now - lastCheckTime < CHECK_INTERVAL) {
        if (currentProxyUrl || liveProvider) return;
    }

    proxyCheckInProgress = true;
    lastCheckTime = now;
    proxyStatus = 'checking';
    const previousRoute = currentProxyUrl || liveProvider ? `${currentProxyUrl || ''}|${liveProvider?.id || ''}` : null;
    const attempt = recordDiagnosticProxyCheck(globalThis.__rteDiagnostics, null, { status: 'checking' });
    let probeResult = { failed: 0 };

    try {
        const availableProxy = await findAvailableProxy(proxyServersFor(proxyProvider, lastAvailableProxy), result => { probeResult = result; });
        liveProvider = await findLiveProvider(proxyProvider, availableProxy);

        if (availableProxy || liveProvider) {
            currentProxyUrl = availableProxy;
            await updateProxyRules(true, availableProxy);
        } else {
            currentProxyUrl = null;
            proxyStatus = 'direct'; // no proxy answers: playlists go to Twitch as the page asked
            await updateProxyRules(false, null);
        }
    } catch (error) {
        proxyStatus = 'error';
        console.error('[ReYohoho] Error in checkAndUpdateProxy:', error);
    } finally {
        if (extensionEnabled && proxyProvider.id === 'auto' && proxyStatus === 'active' && currentProxyUrl && currentProxyUrl !== lastAvailableProxy) {
            lastAvailableProxy = currentProxyUrl;
            try { await chrome.storage.local.set({ lastAvailableProxy }); }
            catch (_) { console.warn('[ReYohoho] Could not remember the available proxy'); }
        }
        const nextRoute = currentProxyUrl || liveProvider ? `${currentProxyUrl || ''}|${liveProvider?.id || ''}` : null;
        const changed = !!previousRoute && previousRoute !== nextRoute;
        recordDiagnosticProxyCheck(globalThis.__rteDiagnostics, attempt, { status: extensionEnabled ? proxyStatus : 'disabled',
            proxy: currentProxyUrl, live: liveProvider?.id || null, failed: probeResult.failed,
            changed, observe: extensionEnabled && (changed || probeResult.failed > 0) });
        proxyCheckInProgress = false;
    }
}

// Message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'diagnosticReport') return false;
    if (message.type === 'getProxyStatus') {
        sendResponse({
            proxyUrl: currentProxyUrl,
            status: extensionEnabled ? proxyStatus : 'disabled',
            rulesActive: rulesActive,
            check: globalThis.__rteDiagnostics?.proxyCheck || null,
            extensionEnabled: extensionEnabled,
            provider: proxyProvider.id,
            live: liveProvider && liveProvider.id
        });
    } else if (message.type === 'extensionToggle') {
        extensionEnabled = message.enabled;
        lastCheckTime = 0;
        checkAndUpdateProxy();
        sendResponse({ success: true });
    } else if (message.type === 'setProxyProvider') {
        // Answer once the rules are rebuilt, so the page reload already uses them.
        applyProxyProvider(message.id).then(() => sendResponse({ success: true }));
    }
    return true;
});

// Storage change listener
chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'local') return;
    if (changes.extensionEnabled) {
        extensionEnabled = changes.extensionEnabled.newValue;
        lastCheckTime = 0;
        checkAndUpdateProxy();
    }
    if (changes.hideAudioOnlyEnabled) {
        hideAudioOnlyEnabled = changes.hideAudioOnlyEnabled.newValue === true;
        // Refresh the DNR rule with the new query param. We deliberately
        // keep currentProxyUrl as-is to avoid an unnecessary proxy probe.
        if (extensionEnabled && currentProxyUrl) {
            updateProxyRules(true, currentProxyUrl);
        }
    }
});

// Re-pick the server for a new provider (a ReYohoho choice goes first in the
// check order). Waits out a running check, which would skip the new provider.
async function applyProxyProvider(id) {
    proxyProvider = getProxyProvider(id);
    while (proxyCheckInProgress) await new Promise((r) => setTimeout(r, 100));
    lastCheckTime = 0;
    await checkAndUpdateProxy();
}

// Navigation listener; channel switches inside the SPA re-check too, so a
// server that got overloaded meanwhile is dropped before the next stream.
function onTwitchNavigation(details) {
    if (details.url.includes("twitch.tv")) {
        checkAndUpdateProxy();
    }
}
chrome.webNavigation.onBeforeNavigate.addListener(onTwitchNavigation);
chrome.webNavigation.onHistoryStateUpdated.addListener(onTwitchNavigation);

async function bootstrap() {
    await loadExtensionState();
    await loadRussiaOnlyFromCache();
    checkAndUpdateProxy();
    refreshRussiaOnlyChannels().catch(e =>
        console.warn('[ReYohoho] russia-only initial refresh failed:', e)
    );
}

chrome.runtime.onStartup.addListener(bootstrap);
chrome.runtime.onInstalled.addListener(bootstrap);

// Initialize
(async () => {
    console.log("[ReYohoho] Chromium background initialized");
    await bootstrap();
})();
