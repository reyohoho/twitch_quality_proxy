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

// Export for different environments
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { getTwitchAuthCookie, checkSingleProxy, findAvailableProxy, findLiveProvider };
}
