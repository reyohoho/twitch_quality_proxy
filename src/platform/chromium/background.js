// ============================================
// ReYohoho Twitch Proxy - Chromium Background Script (MV3)
// ============================================

// @build-include ../core/constants.js
// @build-diagnostics-background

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

// @build-include ../core/proxy-checker.js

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
