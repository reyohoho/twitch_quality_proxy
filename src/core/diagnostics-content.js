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
