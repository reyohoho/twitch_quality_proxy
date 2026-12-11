// ============================================
// ReYohoho Twitch Proxy - Content Script
// ============================================

// ============================================
// ReYohoho Twitch Proxy - Constants
// ============================================

const VERSION = '2.8.12';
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
    if (!check) return { status: 'idle', text: '' };
    if (check.checking) return { status: 'checking', text: 'Проверка…' };
    if (!check.ok) return { status: 'bad', text: check.code ? 'Недоступен · ' + check.code : 'Нет ответа' };
    const parts = [check.country || '—'];
    if (check.quality && check.channel === channel) parts.push(check.quality);
    parts.push(check.ms + ' мс');
    return { status: 'ok', text: parts.join(' · ') };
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
    const current = PROXY_PROVIDERS.find((p) => p.id === state.currentId);
    const shown = selected.id === 'auto' ? current : selected;
    const view = shown ? providerCheckView(state.checks[shown.id], state.channel) : { status: 'idle', text: '' };
    root.querySelector('.reyohoho-server-name').textContent = selected.id === 'auto' && shown ? 'Авто · ' + shown.label : selected.label;
    const notice = root.querySelector('.reyohoho-server-fallback');
    const noticeText = fallbackNotice(selected, current, state.status);
    if (notice && notice.textContent !== noticeText) notice.textContent = noticeText; // unchanged text isn't re-announced
    const meta = root.querySelector('.reyohoho-server-toggle .reyohoho-meta');
    meta.textContent = view.text;
    meta.dataset.status = view.status;
    root.querySelectorAll('.reyohoho-server-option').forEach((option) => {
        const id = option.dataset.id;
        const v = id === 'auto'
            ? { status: 'idle', text: shown && selected.id === 'auto' ? 'Сейчас ' + shown.label : 'Первый доступный' }
            : providerCheckView(state.checks[id], state.channel);
        const optionMeta = option.querySelector('.reyohoho-meta');
        optionMeta.textContent = v.text;
        optionMeta.dataset.status = v.status;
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

// Show/hide the sponsor block on a single panel. Kept in the DOM (toggled via
// display) so an async backend response can reveal it after injection without
// re-rendering the whole panel. Fail-closed: anything other than `true` hides.
function applyTubernetAdState(rootEl, tubernetAdEnabled) {
    if (!rootEl) return;
    const sponsor = rootEl.querySelector('.reyohoho-sponsor');
    if (sponsor) {
        sponsor.style.display = tubernetAdEnabled === true ? '' : 'none';
    }
}

function setPanelCompact(panel, compact) {
    const button = panel.querySelector('.reyohoho-panel-toggle');
    const label = compact ? 'Развернуть ReYohoho' : 'Свернуть ReYohoho';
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
    const sponsorDisplay = tubernetAdEnabled === true ? '' : 'none';
    
    const panel = document.createElement('div');
    panel.className = 'reyohoho-proxy-settings';
    panel.innerHTML = `
    <div class="reyohoho-header">
      <svg class="reyohoho-logo" viewBox="0 0 20 20" aria-hidden="true"><rect width="20" height="20" rx="6" fill="#9147ff"/><path d="M8 6.3v7.4c0 .4.44.64.77.42l5.6-3.7a.5.5 0 0 0 0-.84l-5.6-3.7A.5.5 0 0 0 8 6.3z" fill="#fff"/></svg>
      <span class="reyohoho-title">ReYohoho</span>
      <span class="reyohoho-version">v${VERSION}</span>
      <span class="reyohoho-proxy-status" data-status="${proxyStatus.status}">${getStatusText(proxyStatus.status)}</span>
      <button type="button" class="reyohoho-panel-toggle">
        <span>Развернуть ReYohoho</span>
        <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>
    <p class="reyohoho-playback-note">Через прокси плеер запрашивает только плейлисты. Видео загружается напрямую с Twitch. Если трансляция в России тормозит, обратитесь к своему провайдеру или в РКН.</p>
    <a href="${getSponsorUrl()}" target="_blank" rel="noopener noreferrer" class="reyohoho-sponsor" style="display: ${sponsorDisplay}">
      <span class="reyohoho-sponsor-label">Спонсор</span>
      <span class="reyohoho-sponsor-body">
        <img class="reyohoho-sponsor-icon" src="${getSponsorIcon()}" alt="">
        <span class="reyohoho-sponsor-text">
          <span class="reyohoho-sponsor-name">${SPONSOR_NAME}</span>
          <span class="reyohoho-sponsor-desc">${SPONSOR_DESC}</span>
        </span>
        <svg class="reyohoho-sponsor-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4.5h6v6M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>
    </a>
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
        <button type="button" class="reyohoho-server-toggle" aria-expanded="false" aria-controls="reyohoho-server-list">
          <span class="reyohoho-row-text">
            <span class="reyohoho-row-title">Сервер</span>
            <span class="reyohoho-server-summary">
              <span class="reyohoho-server-name"></span>
              <span class="reyohoho-meta" data-status="idle"></span>
            </span>
          </span>
          <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <span class="reyohoho-server-fallback" role="status"></span>
        <div class="reyohoho-server-list" id="reyohoho-server-list" role="radiogroup" aria-label="Сервер плейлистов" hidden>
          <span class="reyohoho-server-group">ReYohoho</span>
          ${serverOptionsHtml(PROXY_PROVIDERS.filter((p) => !p.live))}
          <span class="reyohoho-server-group">Сторонние</span>
          ${serverOptionsHtml(PROXY_PROVIDERS.filter((p) => p.live))}
          <span class="reyohoho-server-note">Сторонним уходит только имя канала, без вашего аккаунта. Записи сторонним не уходят.</span>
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
          <span class="reyohoho-row-title">Стабильный эфир · экспериментально</span>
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
      <label class="reyohoho-row-text">Diag ID
        <input class="reyohoho-diag-id" type="text" readonly spellcheck="false" value="Получение…" aria-label="Diag ID для поиска диагностических отчётов">
      </label>
      <button type="button" class="reyohoho-diag-copy" disabled>Копировать Diag ID</button>
      <span class="reyohoho-row-desc">При обращении в поддержку пришлите этот ID и время проблемы</span>
      <span class="reyohoho-diag-status reyohoho-row-desc" role="status"></span>
    </div>
    <div class="reyohoho-links">
      <a href="https://t.me/reyohoho_twitch_ext" target="_blank" rel="noopener noreferrer" class="reyohoho-tg-link">
        <svg class="reyohoho-tg-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>
        <span>Новости</span>
      </a>
      <a href="https://boosty.to/sentryward/donate" target="_blank" rel="noopener noreferrer" class="reyohoho-donate-link">
        <svg class="reyohoho-heart-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 14.2 6.9 13.2C3.1 9.8.6 7.5.6 4.7.6 2.4 2.4.6 4.7.6c1.3 0 2.5.6 3.3 1.5C8.8 1.2 10 .6 11.3.6c2.3 0 4.1 1.8 4.1 4.1 0 2.8-2.5 5.1-6.3 8.5L8 14.2z"/></svg>
        <span>Поддержать</span>
      </a>
    </div>
  `;

    setupDiagnosticId(panel, callbacks.getDiagnosticId);
    setPanelCompact(panel, callbacks.panelCompact === true);
    panel.querySelector('.reyohoho-panel-toggle').addEventListener('click', () => {
        const compact = !panel.classList.contains('reyohoho-compact');
        setPanelCompact(panel, compact);
        if (callbacks.onPanelCompactChange) callbacks.onPanelCompactChange(compact);
        if (!compact && callbacks.onPanelShown) callbacks.onPanelShown();
    });

    // Extension toggle handler
    const extToggle = panel.querySelector('#reyohoho-ext-toggle');
    if (extToggle) {
        extToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onExtensionToggle) onExtensionToggle(e.target.checked);
        });
    }

    // Server picker: a disclosure with a radio list. The whole list is probed
    // only when opened (not on every menu open, so 90k viewers don't keep
    // hitting third-party servers); the server in use is probed on menu open.
    const serverRoot = panel.querySelector('.reyohoho-server');
    if (serverRoot) {
        const toggleBtn = serverRoot.querySelector('.reyohoho-server-toggle');
        const list = serverRoot.querySelector('.reyohoho-server-list');
        const options = () => Array.from(list.querySelectorAll('.reyohoho-server-option'));
        const setOpen = (open) => {
            list.hidden = !open;
            toggleBtn.setAttribute('aria-expanded', String(open));
            if (open) {
                if (callbacks.onProviderCheck) callbacks.onProviderCheck();
                (list.querySelector('[aria-checked="true"]') || options()[0]).focus();
            }
        };
        renderProviderSection(panel, callbacks.getProviderState && callbacks.getProviderState());
        toggleBtn.addEventListener('click', () => setOpen(list.hidden));
        list.addEventListener('click', (e) => {
            const option = e.target.closest('.reyohoho-server-option');
            if (!option) return;
            if (option.getAttribute('aria-checked') === 'true') {
                setOpen(false);
                toggleBtn.focus();
            } else if (callbacks.onProviderChange) {
                callbacks.onProviderChange(option.dataset.id);
            }
        });
        list.addEventListener('keydown', (e) => {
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
                toggleBtn.focus();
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
        if (typeof tubernetAdEnabled === 'boolean') {
            applyTubernetAdState(panel, tubernetAdEnabled);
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
    let ircProxyEnabled = false;
    let ircProxyAvailable = true;
    let hideAudioOnlyEnabled = false;
    let stableLiveEnabled = false;
    let panelCompact = false;
    let proxyStatus = { status: 'unknown' };
    // Tubernet sponsor block gate. Fail-closed: starts hidden and is only
    // revealed once the backend explicitly returns ad_enabled=true. A timeout,
    // network error or `false` keeps it hidden.
    let tubernetAdEnabled = false;
    // Playlist server picked in the panel (PROXY_PROVIDERS id) and the last
    // health check per provider: { checking } or checkProxyProvider() + at.
    let proxyProviderId = 'auto';
    const providerChecks = {};
    const PROVIDER_CHECK_TTL = 5 * 60 * 1000;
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
        if (vaftInitialized) return;
        
        try {
            const script = document.createElement('script');
            
            // Chromium: use external file due to CSP restrictions
            // Firefox/Userscript: use inline script
            vaftInitialized = true; return; // vaft.js is loaded as MAIN-world content script via manifest
            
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
            const result = await storageAdapter.get(['extensionEnabled', 'vaftEnabled', 'ircProxyEnabled', 'hideAudioOnlyEnabled', 'proxyProvider', 'panelCompact', 'stableLiveEnabled']);
            proxyProviderId = getProxyProvider(result.proxyProvider).id;
            panelCompact = result.panelCompact === true;
            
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
                // The userscript header reads these before the shared constants exist.
                localStorage.setItem('reyohoho_proxy_provider', JSON.stringify(provider));
                if (provider.base) localStorage.setItem('reyohoho_proxy_url', provider.base);
                localStorage.setItem('reyohoho_live_url', provider.live || '');
            }
            console.log(`[ReYohoho] Playlist server: ${provider.id}`);
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving playlist server:', e);
        }
    }

    // Channel being watched (twitch.tv/<login>), or null on other pages.
    const NON_CHANNEL_PATHS = new Set(['directory', 'videos', 'settings', 'search', 'inventory', 'drops', 'subscriptions',
        'wallet', 'friends', 'downloads', 'turbo', 'p', 'jobs', 'store', 'prime', 'messages', 'following', 'u', 'login', 'signup']);
    function currentChannel() {
        const m = location.pathname.match(/^\/(?:popout\/|moderator\/)?([a-z0-9_]{2,25})(?:\/|$)/i);
        return m && !NON_CHANNEL_PATHS.has(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
    }

    function twitchAuthToken() {
        const m = document.cookie.match(/(?:^|;\s*)auth-token=([^;]+)/);
        return m ? decodeURIComponent(m[1]) : '';
    }

    function providerState() {
        const url = proxyStatus.proxyUrl || (isUserscript ? localStorage.getItem('reyohoho_proxy_url') : null);
        // Live playlists go to the third-party one when the background picked it.
        const current = PROXY_PROVIDERS.find((p) => p.id === proxyStatus.live) || PROXY_PROVIDERS.find((p) => p.base && p.base === url);
        return {
            id: proxyProviderId,
            checks: providerChecks,
            currentId: current ? current.id : null,
            status: proxyStatus.status,
            channel: currentChannel() || PROVIDER_CHECK_CHANNEL
        };
    }

    // Probe providers on the stream being watched (its max quality per server),
    // skipping fresh or running checks; repaints as each answers.
    function checkProviders(list) {
        const channel = currentChannel() || PROVIDER_CHECK_CHANNEL;
        list.filter((p) => p.id !== 'auto').forEach(async (p, index) => {
            if (index) await new Promise(resolve => setTimeout(resolve, index * 100));
            const c = providerChecks[p.id];
            if (c && (c.checking || (c.channel === channel && Date.now() - c.at < PROVIDER_CHECK_TTL))) return;
            providerChecks[p.id] = { checking: true };
            updateProviderInPanels(providerState());
            let result = await checkProxyProvider(p, channel, twitchAuthToken());
            // Channel offline or refused through this server: the server itself may still be fine.
            if (!result.ok && result.code >= 400 && result.code < 500 && channel !== PROVIDER_CHECK_CHANNEL) {
                result = { ...(await checkProxyProvider(p)), quality: null };
            }
            providerChecks[p.id] = { ...result, channel, at: Date.now() };
            updateProviderInPanels(providerState());
        });
    }

    // On menu open only the server in use is probed (shows its exit country).
    function checkCurrentProvider() {
        const s = providerState();
        const id = s.id === 'auto' ? s.currentId : s.id;
        if (id) checkProviders([getProxyProvider(id)]);
    }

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

    // UI Callbacks
    const callbacks = {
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
        onProviderCheck: () => checkProviders(PROXY_PROVIDERS),
        onPanelShown: checkCurrentProvider,
        getDiagnosticId: () => diagnostics.getId?.(),
        getProviderState: providerState
    };

    function publishProxyCheck() {
        let check = proxyStatus.check;
        if (proxyStatus.status === 'disabled') {
            check = { ...check, attempt: check?.attempt || createDiagnosticId(), observe: true, status: 'disabled', at: Date.now() };
        }
        if (check?.observe && check.status !== 'checking') {
            window.dispatchEvent(new CustomEvent('rte-proxy-check', { detail: JSON.stringify(check) }));
        }
    }

    // Get proxy status from background script (extensions)
    async function fetchProxyStatus() {
        if (!isExtension || !api) {
            // For userscript, check localStorage
            if (!extensionEnabled) {
                proxyStatus = { status: 'disabled', check: globalThis.__rteDiagnostics?.proxyCheck || null };
                publishProxyCheck();
                return;
            }
            
            // Route the header's findBestProxy left: '' = none (Twitch directly), null = not checked yet.
            const proxyUrl = localStorage.getItem('reyohoho_proxy_url');
            const liveUrl = localStorage.getItem('reyohoho_live_url');
            const live = PROXY_PROVIDERS.find((p) => p.live && p.live === liveUrl);
            if (proxyUrl === null) {
                proxyStatus = { status: 'checking' };
            } else {
                proxyStatus = { status: proxyUrl || live ? 'active' : 'direct', live: live ? live.id : null,
                    check: globalThis.__rteDiagnostics?.proxyCheck || null };
                publishProxyCheck();
            }
            return;
        }
        
        try {
            const response = await api.runtime.sendMessage({ type: 'getProxyStatus' });
            if (response) {
                proxyStatus = { status: response.status || 'unknown', ...response };
                publishProxyCheck();
            }
        } catch (e) {
            // Extension context may not be available
            proxyStatus = { status: 'unknown' };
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
        setInterval(() => {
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
                if (changes.panelCompact) {
                    panelCompact = changes.panelCompact.newValue === true;
                    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => setPanelCompact(panel, panelCompact));
                }
                if (changes.extensionEnabled) {
                    extensionEnabled = changes.extensionEnabled.newValue !== false;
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
