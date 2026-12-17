// ============================================
// ReYohoho Twitch Proxy - Content Script
// ============================================

// @build-include core/constants.js
// @build-include core/ui-panel.js
// @build-diagnostics-content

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
    let vaftRootObserver = null;
    let ircProxyEnabled = false;
    let ircProxyAvailable = true;
    let hideAudioOnlyEnabled = false;
    let stableLiveEnabled = false;
    let panelCompact = false;
    let playbackNoteDismissed = false;
    let proxyStatus = { status: 'unknown' };
    // Tubernet sponsor block gate. Fail-closed: starts hidden and is only
    // revealed once the backend explicitly returns ad_enabled=true. A timeout,
    // network error or `false` keeps it hidden.
    let tubernetAdEnabled = null;
    // Playlist server picked in the panel (PROXY_PROVIDERS id) and the last
    // staged measurement for each server on this page.
    let proxyProviderId = 'auto';
    const providerChecks = {};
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
        if (vaftInitialized || vaftRootObserver) return;

        // A userscript can run before <html> exists. Waiting for DOMContentLoaded
        // would miss the player's first Worker.
        if (isUserscript && !document.documentElement) {
            vaftRootObserver = new MutationObserver(() => {
                if (!document.documentElement) return;
                vaftRootObserver.disconnect();
                vaftRootObserver = null;
                if (vaftEnabled) injectVAFT();
            });
            vaftRootObserver.observe(document, { childList: true });
            return;
        }
        
        try {
            const script = document.createElement('script');
            
            // Chromium: use external file due to CSP restrictions
            // Firefox/Userscript: use inline script
            // @build-vaft-injection
            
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
            const result = await storageAdapter.get(['extensionEnabled', 'vaftEnabled', 'ircProxyEnabled', 'hideAudioOnlyEnabled', 'proxyProvider', 'panelCompact', 'playbackNoteDismissed', 'stableLiveEnabled']);
            proxyProviderId = getProxyProvider(result.proxyProvider).id;
            panelCompact = result.panelCompact === true;
            playbackNoteDismissed = result.playbackNoteDismissed === true;
            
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
            diagnostics.recorder?.record('extension.toggle', { enabled });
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
                // The preference is shared; the live route is tab-local.
                localStorage.setItem('reyohoho_proxy_provider', JSON.stringify(provider));
                userscriptRoutes.save(provider);
            }
            console.log(`[ReYohoho] Playlist server: ${provider.id}`);
            await diagnostics.flush('settings');
            location.reload();
        } catch (e) {
            console.error('[ReYohoho] Error saving playlist server:', e);
        }
    }

    // The background owns network samples. Only presentation state and the
    // current page's queue live here. Old channel callbacks cannot paint a new tab.
    const currentChannel = () => channelFromUrl(location.href);
    let pickerChannel = null;
    let generation = 0, autoStarted = false, running = 0;
    let queue = [], applyTimer, lastRecovery = 0;
    let selectionRevision = 0;
    let scan = null;

    function providerState() {
        const current = PROXY_PROVIDERS.find(p => p.id === proxyStatus.live)
            || PROXY_PROVIDERS.find(p => p.base && p.base === proxyStatus.proxyUrl);
        return {
            id: proxyProviderId, checks: providerChecks, currentId: current?.id || null,
            scan, enabled: extensionEnabled,
            status: proxyStatus.status, channel: currentChannel(), directChannel: proxyStatus.directChannel
        };
    }

    function resetPicker(channel) {
        generation++;
        selectionRevision++;
        clearTimeout(applyTimer);
        pickerChannel = channel;
        autoStarted = false;
        scan = null;
        queue = [];
        for (const id of Object.keys(providerChecks)) delete providerChecks[id];
        updateProviderInPanels(providerState());
    }

    async function routeRequest(message) {
        if (isUserscript) return userscriptRoutes.handle(message);
        return api.runtime.sendMessage(message);
    }

    function ownChecksPending() {
        return scan?.pending.size && PROXY_PROVIDERS.some(p => p.base && scan.pending.has(p.id));
    }

    function reconsiderRoute() {
        if (!extensionEnabled || proxyProviderId !== 'auto' || !pickerChannel || proxyStatus.directChannel) return;
        const { currentId } = providerState();
        if (providerChecks[currentId]?.checking || ownChecksPending()) return;
        // Continue in pairs on network or playlist failures. A channel refused
        // by two independently reachable routes is likely offline.
        const own = PROXY_PROVIDERS.filter(p => p.base);
        const tested = own.map(p => providerChecks[p.id]).filter(Boolean);
        if (autoStarted && tested.length >= 2 && !tested.some(c => c.ok || c.checking)
            && tested.filter(c => c.stage === 'channel').length < 2) {
            const next = own.filter(p => !providerChecks[p.id]).slice(0, 2);
            if (next.length) { checkProviders(next); return; }
        }
        const channel = pickerChannel, epoch = generation;
        clearTimeout(applyTimer);
        applyTimer = setTimeout(async () => {
            if (epoch !== generation || currentChannel() !== channel || proxyProviderId !== 'auto' || ownChecksPending()) return;
            try {
                const base = await routeRequest({ type: 'applyChannelAuto', channel });
                if (epoch !== generation || currentChannel() !== channel || !extensionEnabled || proxyProviderId !== 'auto') return;
                selectionRevision++;
                if (PROXY_SERVERS.includes(base)) {
                    proxyStatus = { ...proxyStatus, proxyUrl: base, live: null, status: 'active' };
                    const winner = PROXY_PROVIDERS.find(p => p.base === base);
                    if (winner && !providerChecks[winner.id]) checkProviders([winner]);
                } else await fetchProxyStatus();
                updateProviderInPanels(providerState());
            } catch (_) { /* A closed or reloaded tab has no route to update. */ }
        }, 80);
    }

    async function runCheck({ provider, channel, epoch, force }) {
        try {
            if (epoch !== generation || currentChannel() !== channel) return;
            const result = await routeRequest({ type: 'measureProvider', id: provider.id, channel, force });
            if (epoch !== generation || currentChannel() !== channel) return;
            providerChecks[provider.id] = result || { ok: false, channel, stage: 'error' };
        } catch (_) {
            if (epoch === generation) providerChecks[provider.id] = { ok: false, channel, stage: 'error' };
        } finally {
            running--;
            if (epoch === generation && currentChannel() === channel) {
                const completed = scan?.pending.delete(provider.id) && !scan.pending.size;
                if (completed) scan.finishedAt = Date.now();
                updateProviderInPanels(providerState());
                if (provider.base) reconsiderRoute();
            }
            pumpChecks();
        }
    }

    function pumpChecks() {
        while (running < 3 && queue.length) {
            running++;
            void runCheck(queue.shift());
        }
    }

    function hasFreshCheck(id) {
        const sample = providerChecks[id];
        const now = Date.now();
        return sample?.expires > now && sample.recheckAt > now;
    }

    function checkProviders(list, force = false) {
        const channel = currentChannel();
        if (channel !== pickerChannel) resetPicker(channel);
        if (!extensionEnabled || proxyStatus.directChannel) return;
        for (const provider of list) {
            if (!provider || provider.id === 'auto' || providerChecks[provider.id]?.checking) continue;
            if (!force && hasFreshCheck(provider.id)) continue;
            providerChecks[provider.id] = { checking: true, channel };
            queue.push({ provider, channel, epoch: generation, force });
        }
        updateProviderInPanels(providerState());
        pumpChecks();
    }

    function scanProviders(manual = false) {
        const channel = currentChannel();
        if (channel !== pickerChannel) resetPicker(channel);
        if (scan?.pending.size || !extensionEnabled || proxyStatus.directChannel) return;
        const list = PROXY_PROVIDERS.filter(p => p.id !== 'auto');
        const pending = list.filter(p => manual || !hasFreshCheck(p.id));
        if (!pending.length) return;
        clearTimeout(applyTimer);
        scan = { pending: new Set(pending.map(p => p.id)), total: list.length };
        checkProviders(pending, manual ? 'manual' : false);
    }

    function checkCurrentProvider() {
        const state = providerState();
        const id = state.id === 'auto' ? state.currentId : state.id;
        if (id) checkProviders([getProxyProvider(id)]);
    }

    function checkChannel(recovery = false) {
        const channel = currentChannel();
        if (channel !== pickerChannel) resetPicker(channel);
        if (!channel || !extensionEnabled || proxyProviderId !== 'auto' || proxyStatus.directChannel
            || proxyStatus.status !== 'active' || (autoStarted && !recovery)) return;
        const current = PROXY_PROVIDERS.find(p => p.base && p.base === proxyStatus.proxyUrl);
        if (!current || proxyStatus.live) return;
        autoStarted = true;
        const spare = PROXY_PROVIDERS.find(p => p.base && p !== current && p.base === proxyStatus.suggested)
            || PROXY_PROVIDERS.find(p => p.base && p !== current && p.base !== DDG_RELAY);
        checkProviders([current, spare], recovery);
    }

    // Only the player's existing recovery signal triggers an out-of-cycle
    // check. Do not equate every buffering event with a failed proxy.
    window.addEventListener('rte-diagnostic', event => {
        if (proxyProviderId !== 'auto' || typeof event.detail !== 'string'
            || !event.detail.includes('recovery.reload') || Date.now() - lastRecovery < 30000) return;
        try {
            const entry = JSON.parse(event.detail);
            if (entry.type !== 'recovery.reload' || entry.data?.source !== 'watchdog') return;
            lastRecovery = Date.now();
            checkChannel(true);
        } catch (_) {}
    });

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

    function setPlaybackNoteDismissed(hidden) {
        playbackNoteDismissed = hidden;
        document.querySelectorAll('.reyohoho-playback-note').forEach(note => { note.hidden = hidden; });
    }

    if (isUserscript) {
        window.addEventListener('storage', event => {
            if (event.key === 'reyohoho_playbackNoteDismissed') setPlaybackNoteDismissed(event.newValue === 'true');
        });
    }

    // UI Callbacks
    const callbacks = {
        get playbackNoteDismissed() { return playbackNoteDismissed; },
        async onDismissPlaybackNote() {
            setPlaybackNoteDismissed(true);
            try { await storageAdapter.set({ playbackNoteDismissed: true }); }
            catch (_) { console.warn('[ReYohoho] Could not save the dismissed playback notice'); }
        },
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
        onProviderCheck: scanProviders,
        onPanelShown: checkCurrentProvider,
        getDiagnosticId: () => diagnostics.getId?.(),
        getProviderState: providerState
    };

    function publishProxyCheck() {
        let check = proxyStatus.check;
        if (check?.proxy && proxyStatus.proxyUrl && check.proxy !== proxyStatus.proxyUrl) return;
        if (proxyStatus.status === 'disabled') {
            check = { ...check, attempt: check?.attempt || createDiagnosticId(), observe: true, status: 'disabled', at: Date.now() };
        }
        if (check?.observe && check.status !== 'checking') {
            window.dispatchEvent(new CustomEvent('rte-proxy-check', { detail: JSON.stringify(check) }));
        }
    }

    // Get proxy status from background script (extensions)
    async function fetchProxyStatus() {
        const channel = currentChannel(), revision = selectionRevision;
        try {
            const response = isUserscript ? userscriptRoutes.status(channel)
                : await api.runtime.sendMessage({ type: 'getProxyStatus', channel });
            if (channel !== currentChannel() || revision !== selectionRevision) return;
            if (response?.accountRevision != null && proxyStatus.accountRevision != null
                && response.accountRevision !== proxyStatus.accountRevision) resetPicker(channel);
            proxyStatus = { status: 'unknown', ...response };
            publishProxyCheck();
            checkChannel();
        } catch (_) {
            if (revision === selectionRevision) proxyStatus = { status: 'unknown' };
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
        setInterval(async () => {
            const channel = currentChannel();
            if (channel !== pickerChannel) {
                resetPicker(channel);
                if (isUserscript) userscriptRoutes.leave();
                await fetchProxyStatus();
                if (channel === currentChannel() && document.querySelector('.reyohoho-server-picker:not([hidden])')) {
                    scanProviders();
                }
            } else if (channel && !autoStarted && proxyProviderId === 'auto' && proxyStatus.status === 'checking') {
                void fetchProxyStatus();
            }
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
                if (changes.proxyProvider) {
                    proxyProviderId = getProxyProvider(changes.proxyProvider.newValue).id;
                    resetPicker(currentChannel());
                }
                if (changes.playbackNoteDismissed) {
                    setPlaybackNoteDismissed(changes.playbackNoteDismissed.newValue === true);
                }
                if (changes.panelCompact) {
                    panelCompact = changes.panelCompact.newValue === true;
                    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => setPanelCompact(panel, panelCompact));
                }
                if (changes.extensionEnabled) {
                    extensionEnabled = changes.extensionEnabled.newValue !== false;
                    resetPicker(currentChannel());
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
