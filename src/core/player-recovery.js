// General live-player recovery, active with either VAFT or Stable Live.
(function installPlayerRecovery() {
    'use strict';
    function extensionEnabled() {
        try { return localStorage.getItem('reyohoho_enabled') !== 'false'; }
        catch (_) { return false; }
    }
    function enabled() {
        try {
            return extensionEnabled() && (localStorage.getItem('reyohoho_vaft_enabled') === 'true'
                || localStorage.getItem('reyohoho_stable_live') === 'true');
        } catch (_) { return false; }
    }
    // Settings may be restored asynchronously; stay idle until either mode is enabled.
    if (!extensionEnabled() || window.__reyohohoPlayerRecovery) return;
    try {
        const nested = window.frameElement !== null;
        const embed = /^(?:player|embed)\.twitch\.tv$/.test(location.hostname) || location.pathname.startsWith('/embed/');
        if (nested && !embed) return;
        if (location.hostname === 'clips.twitch.tv' || /^\/[^/]+\/clip\//.test(location.pathname)) return;
        if (localStorage.getItem('reyohoho_stall_watchdog') === 'false') return;
    } catch (_) { return; }

    let verbose = true, hardReload = true, stallSeconds = 8, initialSeconds = 18;
    try {
        verbose = localStorage.getItem('reyohoho_stall_verbose') !== 'false';
        hardReload = localStorage.getItem('reyohoho_stall_hard') !== 'false';
        const steady = parseInt(localStorage.getItem('reyohoho_stall_seconds'), 10);
        const initial = parseInt(localStorage.getItem('reyohoho_stall_initial_seconds'), 10);
        if (steady >= 2) stallSeconds = steady;
        if (initial >= 5) initialSeconds = initial;
    } catch (_) {}
    const COOLDOWN_MS = 15000;
    const RESUME_MS = 8000;
    const recovery = window.__reyohohoPlayerRecovery = {
        channelKey,
        lastReloadAt: 0,
        ignorePauseUntil: 0,
        vaft: null,
        isProgrammaticPause(video) {
            return Date.now() < this.ignorePauseUntil || isRteRestarting(video);
        },
        canReload() {
            const cooldown = consecutiveRecoveries < 3 ? COOLDOWN_MS
                : Math.min(300000, 60000 * 2 ** Math.min(consecutiveRecoveries - 3, 3));
            return enabled() && !externalRecoveryBlocked(context().video)
                && (!this.lastReloadAt || Date.now() - this.lastReloadAt >= cooldown);
        },
        noteReload(source, stableBypass = false) {
            try {
                if (pendingRecovery) finishRecovery('unconfirmed', 'superseded');
                const video = context().video;
                pendingRecovery = { source, attempt: ++recoveryAttempt, at: Date.now(), channel: channelKey(), video,
                    time: video?.currentTime ?? -1, frames: totalFrames(video), ticks: 0,
                    originalVideo: hardReload ? video : null,
                    resume: !!video && !video.paused && !video.ended && !video.seeking && !document.hidden };
                window.__rteDiagnostics?.record('recovery.reload', { source, attempt: recoveryAttempt, channel: channelKey(), stallSeconds, initialSeconds, hardReload, stableBypass });
            } catch (_) { pendingRecovery = null; }
            this.lastReloadAt = Date.now();
            consecutiveRecoveries++;
            progressTicks = 0;
            this.ignorePauseUntil = this.lastReloadAt + 2000;
            userPauseIntent = false;
            frozenSince = 0;
            lastTime = -1;
            const state = this.vaft?.state;
            if (state) {
                state.lastReloadAt = this.lastReloadAt;
                state.weJustPaused = this.lastReloadAt;
                state.userPauseIntent = false;
                state.loggedPauseIntent = false;
                state.adStallStartAt = 0;
            }
        }
    };

    // Same named/structural player matches as VAFT, without depending on its closure.
    function findPlayerAndState() {
        const root = document.querySelector('#root');
        if (!root) return null;
        const key = Object.keys(root).find(k => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
        const container = root._reactRootContainer?._internalRoot?.current || root[key];
        const fiber = container?.current || container;
        if (!fiber) return null;
        function find(match) {
            const nodes = [fiber];
            // shortcut: cap private React-tree traversal; fail closed if Twitch grows past this bound.
            for (let count = 0; nodes.length && count < 50000; count++) {
                const node = nodes.pop();
                if (node.stateNode && match(node.stateNode)) return node.stateNode;
                if (node.sibling) nodes.push(node.sibling);
                if (node.child) nodes.push(node.child);
            }
            return null;
        }
        const owner = find(node => node.setPlayerActive && node.props?.mediaPlayerInstance);
        let player = owner?.props.mediaPlayerInstance;
        if (player?.playerInstance) player = player.playerInstance;
        player ||= find(node => node.getHTMLVideoElement && node.getBufferDuration && node.core?.state);
        const state = find(node => node.setSrc && node.setInitialPlaybackSettings)
            || find(node => node.setSrc && node.setStreamManagerNode && !node.getHTMLVideoElement)
            || find(node => node.state?.videoPlayerInstance?.playerMode !== undefined)?.state.videoPlayerInstance;
        return player && state ? { player, state } : null;
    }

    let observedVideo = null, observedPlayer = null, userPauseIntent = false;
    let externalUntil = 0, externalResetPending = false, rteSuspended = false, rteBusySince = 0;
    let lastTime = -1, lastFrames, progressTicks = 0, frozenSince = 0, lastLogAt = 0, lastRecoveryAt = 0;
    let recoveryTimes = [], everPlayed = false, lastChannel = null;
    // Source resets are not recovery; only playback progress or navigation clears retry backoff.
    let consecutiveRecoveries = 0;
    let neverStartedRecoveries = 0, channelUnavailable = false;
    let pendingRecovery = null, recoveryAttempt = 0;
    function finishRecovery(outcome, reason) {
        const pending = pendingRecovery;
        pendingRecovery = null;
        try {
            window.__rteDiagnostics?.record('recovery.' + outcome, {
                source: pending.source, attempt: pending.attempt, ms: Date.now() - pending.at, reason,
                resumeAttempted: !!pending.resumeAttempted
            });
        } catch (_) {}
    }
    function totalFrames(video) {
        try { return video?.getVideoPlaybackQuality?.().totalVideoFrames; } catch (_) { return undefined; }
    }
    // A hard reload can replace both the player and its video after play() returns.
    // Only the teardown pause belongs to us. Never retry a viewer's pause.
    function cancelResume() {
        if (pendingRecovery) pendingRecovery.resume = false;
    }
    function setUserPause(paused) {
        userPauseIntent = paused;
        if (recovery.vaft?.state) recovery.vaft.state.userPauseIntent = paused;
    }
    // A native pause during setSrc is expected. Explicit player controls take
    // precedence even during that grace period, including keyboard activation.
    function playbackControl(event) {
        if (!pendingRecovery) return;
        const target = event.target;
        const button = target?.closest?.('[data-a-target="player-play-pause-button"]');
        if (event.type === 'keydown') {
            if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
            const code = event.code || event.key;
            if (code !== 'MediaPlayPause' && code !== 'MediaPause') {
                if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName)
                    || (!button && (/^(BUTTON|A)$/.test(target?.tagName)
                        || target?.closest?.('[role="button"], [role="slider"], [role="textbox"]')))) return;
                if (code !== 'Space' && code !== 'KeyK' && !(button && (code === 'Enter' || code === 'NumpadEnter'))) return;
            }
        } else {
            if (event.button > 0) return;
            if (target !== observedVideo && !button && !target?.matches?.('[data-a-target="player-overlay-click-handler"]')) return;
        }
        pendingRecovery.userControl = true;
        cancelResume();
    }
    for (const type of ['pointerdown', 'click', 'keydown']) document.addEventListener(type, playbackControl, true);
    function observeRecovery(video, blocked, player) {
        const pending = pendingRecovery;
        if (!pending) return;
        if (pending.channel !== channelKey()) { finishRecovery('unconfirmed', 'navigation'); return; }
        if (!enabled()) { finishRecovery('unconfirmed', 'disabled'); return; }
        if (pending.userControl && video?.paused) setUserPause(true);
        if (blocked || (video && isUserPaused(video))) { finishRecovery('unconfirmed', 'external-control'); return; }
        if (!video) {
            if (Date.now() - pending.at >= 45000) finishRecovery('unconfirmed', 'observation-timeout');
            return;
        }
        const age = Date.now() - pending.at;
        if (pending.resume && (document.hidden || navigator.onLine === false || isOffline() || video.ended
            || video.seeking || video.error || age > RESUME_MS)) cancelResume();
        if (pending.resume && video !== pending.originalVideo && age >= 2000 && video.paused && video.readyState >= 1) {
            cancelResume();
            pending.resumeAttempted = true;
            try { player.play()?.catch?.(() => {}); } catch (_) {}
        }
        const frames = totalFrames(video);
        const hasFrames = video.videoWidth > 0 && video.videoHeight > 0 && Number.isFinite(frames) && Number.isFinite(pending.frames);
        const progressing = video === pending.video && video.currentTime - pending.time > 0.05
            && (!hasFrames || frames > pending.frames)
            && !video.paused && !video.seeking && !video.ended && !video.error && video.readyState >= 2;
        if (progressing) cancelResume();
        pending.ticks = progressing ? pending.ticks + 1 : 0;
        pending.video = video; pending.time = video.currentTime; pending.frames = frames;
        if (pending.ticks >= 2) finishRecovery('progress', 'primary-video-advancing');
        else if (Date.now() - pending.at >= 45000) finishRecovery('unconfirmed', 'observation-timeout');
    }
    function noteExternalReset() {
        // One grace period per failed start; repeated loadstart events are not progress.
        if (externalResetPending) return;
        externalResetPending = true;
        externalUntil = Date.now() + initialSeconds * 1000;
        recovery.ignorePauseUntil = Math.max(recovery.ignorePauseUntil, Date.now() + 2000);
        frozenSince = 0;
        lastTime = -1;
        neverStartedRecoveries = 0;
        channelUnavailable = false;
    }
    function onSourceReset(event) {
        // A new load on the same DOM element is also a valid replacement.
        if (event?.type === 'loadstart' && pendingRecovery?.originalVideo === event.target) {
            pendingRecovery.originalVideo = null;
        }
        if (!enabled() || (recovery.lastReloadAt && Date.now() - recovery.lastReloadAt < COOLDOWN_MS)) return;
        noteExternalReset();
    }
    function playerContainer(video) {
        return video?.closest('.persistent-player, [data-a-target="video-player"], .video-player')
            || video?.closest('.video-player__container') || null;
    }
    function isRteRewinding(video) {
        const vod = playerContainer(video)?.querySelector('.rte-lr-vod-video');
        return !!(vod?.isConnected && vod.getClientRects().length && getComputedStyle(vod).visibility !== 'hidden');
    }
    function isRteRestarting(video) {
        const now = Date.now();
        const busy = playerContainer(video)?.querySelector('.rte-restart-player-button[aria-busy="true"]');
        if (!busy) rteBusySince = 0;
        else if (!rteBusySince) rteBusySince = now;
        // RTE's restart waits up to 20s; a stale busy button must not disable us forever.
        return !!busy && now - rteBusySince < 20000;
    }
    function externalRecoveryBlocked(video) {
        const now = Date.now();
        const restarting = isRteRestarting(video);
        if (isRteRewinding(video) || restarting) {
            rteSuspended = true;
            frozenSince = 0;
            lastTime = -1;
            return true;
        }
        if (rteSuspended) {
            rteSuspended = false;
            externalResetPending = false;
            noteExternalReset();
        }
        return now < externalUntil;
    }
    function onPause() {
        if (pendingRecovery?.userControl) { setUserPause(true); return; }
        const ownPause = recovery.isProgrammaticPause(observedVideo);
        if (ownPause && pendingRecovery?.originalVideo === observedVideo) return;
        if (observedVideo?.readyState >= 2) cancelResume();
        const vaftPause = recovery.vaft?.state.weJustPaused;
        if (observedVideo?.error?.code >= 2) return;
        if (!ownPause && (!vaftPause || Date.now() - vaftPause > 2000)) userPauseIntent = true;
    }
    function onPlay() {
        if (pendingRecovery) pendingRecovery.userControl = false;
        setUserPause(false);
    }
    function observe(video) {
        if (video === observedVideo) return;
        if (observedVideo) {
            observedVideo.removeEventListener('pause', onPause);
            observedVideo.removeEventListener('play', onPlay);
            observedVideo.removeEventListener('emptied', onSourceReset);
            observedVideo.removeEventListener('loadstart', onSourceReset);
        }
        const replaced = video && (observedVideo || everPlayed);
        observedVideo = video;
        const replacing = pendingRecovery?.resume && pendingRecovery.channel === channelKey()
            && Date.now() - pendingRecovery.at <= RESUME_MS;
        userPauseIntent = !!(!replacing && video?.paused && video.readyState >= 2 && Date.now() >= recovery.ignorePauseUntil);
        lastTime = -1;
        frozenSince = 0;
        if (video) {
            video.addEventListener('pause', onPause);
            video.addEventListener('play', onPlay);
            video.addEventListener('emptied', onSourceReset);
            video.addEventListener('loadstart', onSourceReset);
            if (replaced) onSourceReset();
        }
    }
    function context() {
        let ps = recovery.vaft?.getPlayerAndState();
        if (!ps?.player || !ps?.state) ps = findPlayerAndState();
        const player = ps?.player;
        const candidate = player?.getHTMLVideoElement?.();
        const video = candidate?.isConnected === false ? null : candidate || null;
        if (player && observedPlayer && player !== observedPlayer) onSourceReset();
        if (player) observedPlayer = player;
        observe(video);
        return { ps, player, video };
    }
    function channelKey() {
        if (location.hostname === 'player.twitch.tv') {
            const name = new URLSearchParams(location.search).get('channel') || '';
            return /^[a-z0-9_]{2,25}$/i.test(name) ? name.toLowerCase() : null;
        }
        return (location.pathname || '').match(/^\/(?:popout\/|moderator\/)?([^/]+)/i)?.[1].toLowerCase() || null;
    }
    function isOffline() {
        return !!document.querySelector('#offline-channel-main-content, [data-a-target="player-overlay-offline"], [data-test-selector="offline-channel"]');
    }
    function isUserPaused(video) {
        return video.paused && (userPauseIntent || recovery.vaft?.state.userPauseIntent);
    }
    function bufferAhead(video) {
        for (let i = 0; i < video.buffered.length; i++) {
            if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) {
                return video.buffered.end(i) - video.currentTime;
            }
        }
        return 0;
    }
    function snapshot(reason, c) {
        if (!verbose) return;
        const video = c.video;
        const ahead = bufferAhead(video);
        console.log('[ReYohoho WD] ' + reason + ' | t=' + video.currentTime.toFixed(2)
            + ' ahead=' + ahead.toFixed(2) + ' paused=' + video.paused
            + ' readyState=' + video.readyState + ' hidden=' + document.hidden);
    }
    function preserveSettings(c) {
        try {
            const player = c.player, video = c.video;
            const group = player.getQuality?.()?.group || player.core?.state?.quality?.group;
            if (group && player.isAutoQualityMode?.() === false && !localStorage.getItem('video-quality')) {
                localStorage.setItem('video-quality', JSON.stringify({ default: group }));
            }
            localStorage.setItem('video-muted', JSON.stringify({ default: video.muted }));
            localStorage.setItem('volume', String(player.getVolume?.() ?? video.volume));
        } catch (_) {}
    }
    function recover(c) {
        const now = Date.now();
        if (!c.ps?.state?.setSrc || !recovery.canReload('watchdog')) return;
        recoveryTimes = recoveryTimes.filter(t => now - t < 5 * 60 * 1000);
        if (recoveryTimes.length >= 6) return;
        if (!everPlayed && neverStartedRecoveries >= 1) {
            channelUnavailable = true;
            return;
        }
        recoveryTimes.push(now);
        lastRecoveryAt = now;
        if (!everPlayed) neverStartedRecoveries++;
        snapshot('RECOVERY ' + (hardReload ? 'hard' : 'soft') + ' reload', c);
        userPauseIntent = false;
        preserveSettings(c);
        const video = c.video, wasUnmuted = !video.muted, channel = channelKey();
        let stableBypass = false;
        if (!everPlayed && video.readyState < 2 && !totalFrames(video) && recovery.bypassStableLive) {
            try { recovery.bypassStableLive(); stableBypass = true; } catch (_) {}
        }
        recovery.noteReload('watchdog', stableBypass);
        let done = false, unmuteCurrent = wasUnmuted, unmuteOriginal = wasUnmuted;
        const restore = () => {
            if (done) return;
            done = true;
            document.removeEventListener('canplay', listener, true);
            document.removeEventListener('playing', listener, true);
            document.removeEventListener('loadeddata', listener, true);
            document.removeEventListener('volumechange', volumeListener, true);
            if (channelKey() !== channel) return;
            try {
                const current = context().video;
                if (current && unmuteCurrent) current.muted = false;
                if (unmuteOriginal && video !== current && video.isConnected) video.muted = false;
            } catch (_) {}
        };
        const volumeListener = event => {
            if (event.target.muted) return;
            // Once another owner unmutes a video, later mute choices are no longer ours to undo.
            if (event.target === video) unmuteOriginal = false;
            if (event.target === context().video) unmuteCurrent = false;
            if (!unmuteOriginal && !unmuteCurrent) restore();
        };
        const listener = event => {
            if (event.target === context().video) restore();
        };
        if (wasUnmuted) {
            video.muted = true;
            document.addEventListener('canplay', listener, true);
            document.addEventListener('playing', listener, true);
            document.addEventListener('loadeddata', listener, true);
            document.addEventListener('volumechange', volumeListener, true);
            setTimeout(restore, 4000);
        }
        try {
            c.ps.state.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: true });
            context().player?.play()?.catch?.(() => {});
        } catch (error) {
            restore();
            console.warn('[ReYohoho WD] recovery error:', error);
        }
    }

    setInterval(() => {
        try {
            if (!enabled()) {
                frozenSince = 0;
                if (pendingRecovery) finishRecovery('unconfirmed', 'disabled');
                return;
            }
            const channel = channelKey();
            if (channel !== lastChannel) recovery.resetStableLive?.();
            const now = Date.now(), c = context();
            if (!c.player || !c.video || c.ps.state?.props?.content?.type !== 'live') {
                observeRecovery(null, false);
                lastTime = -1;
                frozenSince = 0;
                return;
            }
            if (channel !== lastChannel) {
                if (lastChannel !== null) {
                    consecutiveRecoveries = 0;
                    recoveryTimes = [];
                    externalUntil = 0;
                    externalResetPending = false;
                    rteSuspended = false;
                    rteBusySince = 0;
                }
                lastChannel = channel;
                everPlayed = false;
                frozenSince = 0;
                lastTime = -1;
                neverStartedRecoveries = 0;
                channelUnavailable = false;
            }
            const video = c.video, time = video.currentTime;
            const externalBlocked = externalRecoveryBlocked(video);
            observeRecovery(video, rteSuspended, c.player);
            if (rteSuspended) return;
            const ahead = bufferAhead(video);
            const advancing = lastTime >= 0 && time - lastTime > 0.05;
            const frames = totalFrames(video);
            const hasFrames = video.videoWidth > 0 && video.videoHeight > 0 && Number.isFinite(frames) && Number.isFinite(lastFrames);
            const progressing = advancing && !video.paused && !video.seeking && !video.ended && !video.error && video.readyState >= 2
                && (!hasFrames || frames > lastFrames);
            progressTicks = progressing ? progressTicks + 1 : 0;
            if (progressTicks >= 2) consecutiveRecoveries = 0;
            lastTime = time; lastFrames = frames;
            if (advancing || video.ended) {
                if (advancing) {
                    externalResetPending = false;
                    externalUntil = 0;
                    everPlayed = true;
                    neverStartedRecoveries = 0;
                    channelUnavailable = false;
                }
                frozenSince = 0;
                return;
            }
            const deadAfterReload = !everPlayed && neverStartedRecoveries >= 1 && lastRecoveryAt
                && now - lastRecoveryAt >= 8000 && c.player.getState?.() === 'Idle'
                && video.readyState === 0 && video.buffered.length === 0;
            if (channelUnavailable || isOffline() || deadAfterReload) {
                channelUnavailable = true;
                frozenSince = 0;
                return;
            }
            const mediaFailed = video.error?.code >= 2;
            if (isUserPaused(video) || document.hidden || navigator.onLine === false || (!mediaFailed && ahead >= 1.5)) {
                frozenSince = 0;
                return;
            }
            if (!frozenSince) { frozenSince = now; snapshot('freeze start (buffer drained)', c); }
            const vaft = recovery.vaft;
            const settling = !everPlayed || vaft?.state.inAdBreak || vaft?.isStripping()
                || (recovery.lastReloadAt && now - recovery.lastReloadAt < 20000);
            const threshold = settling ? initialSeconds : stallSeconds;
            if (verbose && now - lastLogAt >= 2000) {
                lastLogAt = now;
                snapshot('frozen ' + ((now - frozenSince) / 1000).toFixed(1) + 's (need ' + threshold + 's)', c);
            }
            if (!externalBlocked && now - frozenSince >= threshold * 1000 && recovery.canReload('watchdog')) {
                frozenSince = 0;
                recover(c);
            }
        } catch (error) {
            frozenSince = 0;
            lastTime = -1;
            if (verbose) console.warn('[ReYohoho WD] observation unavailable:', error);
        }
    }, 1000);
    console.log('[ReYohoho WD] watchdog ready for VAFT / Stable Live (stall=' + stallSeconds + 's)');
})();
