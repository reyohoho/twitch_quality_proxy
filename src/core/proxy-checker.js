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

// Export for different environments
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { getTwitchAuthCookie, checkSingleProxy, findAvailableProxy, findLiveProvider };
}
