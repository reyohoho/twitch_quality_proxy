// ============================================
// ReYohoho Twitch Proxy - Firefox Background Script (MV2)
// ============================================

const api = typeof browser !== 'undefined' ? browser : chrome;

// @build-include ../core/constants.js
// @build-diagnostics-background

let currentProxyUrl = null;
let lastAvailableProxy = null;
let proxyCheckInProgress = false;
let lastCheckTime = 0;
let proxyListener = null;
let proxyStatus = 'unknown';
let lastInterceptTime = 0;
let interceptCount = 0;
let extensionEnabled = true;
let hideAudioOnlyEnabled = false;
let proxyProvider = getProxyProvider('auto');
// Third-party provider serving live playlists now (findLiveProvider), or null.
let liveProvider = null;

let russiaOnlyChannelsSet = new Set();

function setsEqual(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
}

async function loadRussiaOnlyFromCache() {
    try {
        const r = await api.storage.local.get([RUSSIA_ONLY_STORAGE_KEY]);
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
    const list = await fetchRussiaOnlyChannels(proxyServersFor(proxyProvider, lastAvailableProxy));
    if (!list) {
        console.warn('[ReYohoho] russia-only refresh: no servers responded, keeping current list');
        return false;
    }
    const next = new Set(list);
    const changed = !setsEqual(next, russiaOnlyChannelsSet);
    russiaOnlyChannelsSet = next;
    try {
        await api.storage.local.set({ [RUSSIA_ONLY_STORAGE_KEY]: list });
    } catch (e) {
        console.warn('[ReYohoho] Error saving russia-only cache:', e);
    }
    console.log(`[ReYohoho] russia-only refreshed from backend: ${next.size} channels${changed ? ' (changed)' : ''}`);
    return changed;
}

function isRussiaOnlyUsherUrlFromSet(url) {
    if (!url || russiaOnlyChannelsSet.size === 0) return false;
    const ch = extractTwitchChannelFromUsherUrl(url);
    return ch ? russiaOnlyChannelsSet.has(ch) : false;
}

// Load extension enabled state
async function loadExtensionState() {
    try {
        const result = await api.storage.local.get(['extensionEnabled', 'hideAudioOnlyEnabled', 'proxyProvider', 'lastAvailableProxy']);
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

// @build-include ../core/proxy-checker.js

function createProxyListener(authToken = "") {
    return function(details) {
        console.log("[ReYohoho] Proxy listener triggered for:", details.url);
        const originalUrl = details.url;

        if (isRussiaOnlyUsherUrlFromSet(originalUrl)) {
            console.log("[ReYohoho] Russia-only channel, bypassing proxy:", originalUrl);
            return {};
        }

        // Third-party provider: live playlists only, rebuilt from the channel
        // (no token or query of the user leaves for them).
        const channel = extractTwitchChannelFromUsherUrl(originalUrl);
        const override = tabRoutes.lookup(details.tabId, channel);
        const liveChannel = !override && liveProvider && channel;
        if (liveChannel) {
            return { redirectUrl: liveProvider.live.replace('{channel}', liveChannel) };
        }

        // No ReYohoho server usable: the rest (VODs) goes to Twitch directly.
        const proxyUrl = override || currentProxyUrl;
        if (!proxyUrl) return {};
        // Read the live toggle each time so a UI change applies on the
        // very next request without re-installing the listener.
        const hideAudioOnlyParam = hideAudioOnlyEnabled ? "&hide_audio_only=true" : "";
        const redirectUrl = proxyUrl + originalUrl + (canSendTwitchAuth(proxyUrl) ? authToken : "") + hideAudioOnlyParam;
        console.log(`[ReYohoho] Using proxy: ${proxyUrl} (hideAudioOnly=${hideAudioOnlyEnabled})`);
        
        // Track successful intercept
        lastInterceptTime = Date.now();
        interceptCount++;
        
        // Notify content scripts about the intercept
        api.tabs.query({ url: "*://*.twitch.tv/*" }).then(tabs => {
            tabs.forEach(tab => {
                api.tabs.sendMessage(tab.id, { 
                    type: 'proxyIntercept', 
                    time: lastInterceptTime,
                    count: interceptCount,
                    proxy: proxyUrl
                }).catch(() => {});
            });
        });
        
        return {
            redirectUrl: redirectUrl
        };
    };
}

let proxyRulesUpdate = Promise.resolve();
async function updateProxyRules(enable) {
    const previous = proxyRulesUpdate;
    let release;
    proxyRulesUpdate = new Promise(resolve => { release = resolve; });
    await previous;
    try {
        return await replaceProxyRules(enable);
    } finally { release(); }
}

async function replaceProxyRules(enable) {
    console.log("[ReYohoho] Updating proxy rules, enable:", enable);
    try {
        if (proxyListener) {
            api.webRequest.onBeforeRequest.removeListener(proxyListener);
            proxyListener = null;
            console.log("[ReYohoho] Proxy listener removed");
        }

        if (enable && extensionEnabled) {
            let authToken = "";

            try {
                const cookie = await getTwitchAuthCookie(api.cookies, api.permissions);
                if (cookie && cookie.value) {
                    authToken = "&auth=" + cookie.value;
                    console.log("[ReYohoho] Auth token retrieved");
                }
            } catch (error) {
                console.error("[ReYohoho] Error retrieving auth token:", error);
            }

            proxyListener = createProxyListener(authToken);
            api.webRequest.onBeforeRequest.addListener(
                proxyListener,
                {
                    urls: ["https://usher.ttvnw.net/*"]
                },
                ["blocking"]
            );
            proxyStatus = extensionEnabled ? 'active' : 'disabled';
            console.log("[ReYohoho] Proxy listener enabled");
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
        await updateProxyRules(false);
        return;
    }
    if (proxyCheckInProgress) return;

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
        currentProxyUrl = availableProxy;
        // Old per-tab overrides take priority over the shared fallback.
        if (!availableProxy) await tabRoutes.reset();
        liveProvider = await findLiveProvider(proxyProvider, availableProxy);

        // A later manual scan can recover one live route even in direct mode.
        // Leave the passive listener installed so that route actually applies.
        const installed = await updateProxyRules(true);
        if (installed && extensionEnabled && !availableProxy && !liveProvider) proxyStatus = 'direct';
    } catch (error) {
        proxyStatus = 'error';
        console.error('[ReYohoho] Error in checkAndUpdateProxy:', error);
    } finally {
        if (extensionEnabled && proxyProvider.id === 'auto' && proxyStatus === 'active' && currentProxyUrl && currentProxyUrl !== lastAvailableProxy) {
            lastAvailableProxy = currentProxyUrl;
            try { await api.storage.local.set({ lastAvailableProxy }); }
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

const tabRoutes = createTabRoutes(api);

// Message listener
api.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
            lastInterceptTime: lastInterceptTime,
            check: globalThis.__rteDiagnostics?.proxyCheck || null,
            interceptCount: interceptCount,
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
        // Answer once the listener uses the new provider, so the page reload does too.
        applyProxyProvider(message.id).then(() => sendResponse({ success: true }));
    }
    return true;
});

// Storage change listener
api.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'local') return;
    if (changes.extensionEnabled) {
        extensionEnabled = changes.extensionEnabled.newValue;
        lastCheckTime = 0;
        checkAndUpdateProxy();
    }
    if (changes.hideAudioOnlyEnabled) {
        hideAudioOnlyEnabled = changes.hideAudioOnlyEnabled.newValue === true;
        // No need to re-install the listener: it reads
        // hideAudioOnlyEnabled at request time.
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
if (api.webNavigation) {
    const onTwitchNavigation = function(details) {
        if (details.url.includes("twitch.tv")) {
            checkAndUpdateProxy();
        }
    };
    api.webNavigation.onBeforeNavigate.addListener(onTwitchNavigation);
    api.webNavigation.onHistoryStateUpdated.addListener(onTwitchNavigation);
}

// Request listener for twitch URLs
api.webRequest.onBeforeRequest.addListener(
    function(details) {
        checkAndUpdateProxy();
    },
    {
        urls: ["https://twitch.tv/*", "https://www.twitch.tv/*"]
    },
    []
);

setInterval(() => {
    refreshRussiaOnlyChannels().catch(e =>
        console.warn('[ReYohoho] russia-only periodic refresh failed:', e)
    );
}, RUSSIA_ONLY_FETCH_INTERVAL);

async function bootstrap() {
    await loadExtensionState();
    await loadRussiaOnlyFromCache();
    checkAndUpdateProxy();
    refreshRussiaOnlyChannels().catch(e =>
        console.warn('[ReYohoho] russia-only initial refresh failed:', e)
    );
}

// Startup/Install listeners
if (api.runtime.onStartup) {
    api.runtime.onStartup.addListener(bootstrap);
}

if (api.runtime.onInstalled) {
    api.runtime.onInstalled.addListener(bootstrap);
}

// Initialize
(async () => {
    console.log("[ReYohoho] Firefox background initialized");
    await bootstrap();
})();
