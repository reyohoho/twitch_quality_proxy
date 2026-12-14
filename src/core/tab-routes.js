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
