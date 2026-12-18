// ============================================
// ReYohoho Twitch Proxy - Chromium Background Script (MV3)
// ============================================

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
        const list = await fetchRussiaOnlyChannels(proxyServersFor(proxyProvider, lastAvailableProxy));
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

// The normal background route remains the default for VOD, new tabs and startup.
// A measured live route only applies to this tab AND this exact Twitch login.
function createTabRoutes(api, dnr) {
    const routes = new Map();
    const selecting = new Map();
    const priority = 10;
    const ruleId = tabId => tabId + 1;
    const filter = channel => '^https://usher\\.ttvnw\\.net/api/(?:v[12]/)?channel/hls/' + channel + '\\.m3u8';
    // Session rules outlive MV3 service workers. Recover only known routes and
    // channel names; do not copy signed redirects to storage or diagnostics.
    async function restore() {
        if (!dnr) return;
        for (const rule of await dnr.getSessionRules()) {
            const tabId = rule.condition.tabIds?.[0];
            const channel = rule.condition.regexFilter?.match(/\/hls\/([a-z0-9_]{2,25})/i)?.[1];
            const base = PROXY_SERVERS.find(s => rule.action.redirect?.regexSubstitution?.startsWith(s));
            if (channel && base && rule.priority === priority && rule.id === ruleId(tabId)
                && rule.condition.regexFilter === filter(channel)) routes.set(tabId, { channel, base });
        }
    }
    let pending = restore().catch(() => {});
    function serialize(change) {
        const next = pending.then(change);
        pending = next.catch(() => {});
        return next;
    }
    async function readAuth() {
        try { return (await getTwitchAuthCookie(api.cookies, api.permissions))?.value || ''; }
        catch (_) { return ''; }
    }
    function lookup(tabId, channel) {
        const route = routes.get(tabId);
        if (!extensionEnabled || proxyProvider.id !== 'auto' || channel !== route?.channel
            || !channel || russiaOnlyChannelsSet.has(channel)) return null;
        return route.base;
    }
    async function apply(tabId, channel, base) {
        if (dnr) {
            const addRules = [];
            if (base) {
                const token = canSendTwitchAuth(base) ? await readAuth() : '';
                const auth = token ? '&auth=' + token : '';
                const hide = hideAudioOnlyEnabled ? '&hide_audio_only=true' : '';
                if (!extensionEnabled || proxyProvider.id !== 'auto') return;
                addRules.push({
                    id: ruleId(tabId), priority,
                    action: { type: 'redirect', redirect: { regexSubstitution: base + '\\0' + auth + hide } },
                    condition: { tabIds: [tabId], initiatorDomains: ['twitch.tv'], regexFilter: filter(channel),
                        resourceTypes: ['xmlhttprequest', 'media'] }
                });
            }
            await dnr.updateSessionRules({ removeRuleIds: [ruleId(tabId)], addRules });
        }
        if (base) routes.set(tabId, { channel, base });
        else routes.delete(tabId);
    }
    function reset() {
        selecting.clear();
        return serialize(async () => {
            if (dnr && routes.size) await dnr.updateSessionRules({ removeRuleIds: [...routes.keys()].map(ruleId) });
            routes.clear();
        });
    }
    function refresh() {
        return serialize(async () => {
            for (const [tabId, route] of routes) {
                await apply(tabId, route.channel, lookup(tabId, route.channel));
            }
        });
    }
    function leave(tabId, channel) {
        selecting.delete(tabId);
        serialize(async () => {
            if (routes.has(tabId) && routes.get(tabId).channel !== channel) await apply(tabId, null, null);
        });
    }
    // Session and dynamic redirects may contain the previous account's token.
    // Drop them on a Twitch login change, even if the preferred base stays the same.
    let accountRevision = 0;
    api.cookies?.onChanged?.addListener(async ({ cookie }) => {
        if (cookie?.name !== 'auth-token' || !/(^|\.)twitch\.tv$/i.test(cookie.domain)) return;
        accountRevision++;
        for (const key of healthCache.keys()) if (key.startsWith('playlist:proxy')) healthCache.delete(key);
        for (const [key, task] of healthPending) {
            if (!key.startsWith('playlist:proxy')) continue;
            healthPending.delete(key);
            task.ctrl.abort('rte-account-changed');
        }
        try {
            await reset();
            await updateProxyRules(extensionEnabled, currentProxyUrl);
        } catch (_) {
            console.warn('[ReYohoho] Could not refresh the account route');
        }
    });
    function onNavigate(details) {
        if (details.frameId === 0) leave(details.tabId, channelFromUrl(details.url));
    }
    api.tabs?.onRemoved?.addListener(id => leave(id, null));
    api.webNavigation?.onCommitted?.addListener(onNavigate);
    api.webNavigation?.onHistoryStateUpdated?.addListener(onNavigate);

    async function handle(message, sender) {
        const tabId = sender.tab?.id;
        if (sender.id !== api.runtime.id || !Number.isInteger(tabId) || tabId < 0 || sender.frameId !== 0
            || !/^https:\/\/(?:www\.|dashboard\.)?twitch\.tv\//i.test(sender.url || '')) return null;
        const channel = message.channel;
        if (channel !== channelFromUrl(sender.tab.url || sender.url)) return null;
        if (message.type === 'measureProvider') {
            const provider = getProxyProvider(message.id);
            if (provider.id === 'auto' || !extensionEnabled || russiaOnlyChannelsSet.has(channel)) return null;
            return measureProvider(provider, channel, readAuth, message.force);
        }
        if (message.type !== 'applyChannelAuto' || !channel || !extensionEnabled || proxyProvider.id !== 'auto'
            || russiaOnlyChannelsSet.has(channel)) return null;
        const request = Symbol();
        selecting.set(tabId, request);
        try {
            // Network I/O must not hold up updates in unrelated tabs.
            const best = await confirmChannelRoute(channel, lookup(tabId, channel) || currentProxyUrl);
            return await serialize(async () => {
                if (selecting.get(tabId) !== request || !extensionEnabled || proxyProvider.id !== 'auto'
                    || russiaOnlyChannelsSet.has(channel)) return null;
                if (best !== lookup(tabId, channel)) await apply(tabId, channel, best);
                return lookup(tabId, channel);
            });
        } finally {
            if (selecting.get(tabId) === request) selecting.delete(tabId);
        }
    }
    return { handle, reset, refresh, lookup, get accountRevision() { return accountRevision; } };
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
                if (cookie && cookie.value && canSendTwitchAuth(proxyUrl)) {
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
        await tabRoutes.reset();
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
        const availableProxy = await findAvailableProxy(proxyServersFor(proxyProvider, lastAvailableProxy), result => { probeResult = result; }, !!proxyProvider.base);
        // Old per-tab overrides take priority over the shared fallback.
        if (!availableProxy) await tabRoutes.reset();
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
            proxy: currentProxyUrl, live: liveProvider?.id || null, failed: probeResult.failed, candidates: probeResult.candidates, transferFailures: probeResult.transferFailures,
            changed, observe: extensionEnabled && (changed || probeResult.failed > 0) });
        proxyCheckInProgress = false;
    }
}

const tabRoutes = createTabRoutes(chrome, chrome.declarativeNetRequest);

// Message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'diagnosticReport') return false;
    if (message.type === 'measureProvider' || message.type === 'applyChannelAuto') {
        (async () => {
            try { sendResponse(await tabRoutes.handle(message, sender)); }
            catch (_) { sendResponse(null); }
        })();
        return true;
    }
    if (message.type === 'getProxyStatus') {
        const route = tabRoutes.lookup(sender.tab?.id, message.channel);
        sendResponse({
            proxyUrl: route || currentProxyUrl,
            accountRevision: tabRoutes.accountRevision,
            suggested: proxyProvider.id === 'auto' ? bestChannelRoute(message.channel, route || currentProxyUrl, true) : null,
            directChannel: !!message.channel && russiaOnlyChannelsSet.has(message.channel),
            status: extensionEnabled ? (route ? 'active' : proxyStatus) : 'disabled',
            rulesActive: rulesActive,
            check: globalThis.__rteDiagnostics?.proxyCheck || null,
            extensionEnabled: extensionEnabled,
            provider: proxyProvider.id,
            live: !route && liveProvider ? liveProvider.id : null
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
        tabRoutes.refresh().catch(() => {});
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
    await tabRoutes.reset();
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
