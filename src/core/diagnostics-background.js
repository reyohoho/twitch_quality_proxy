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
