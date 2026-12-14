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
