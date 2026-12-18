#!/usr/bin/env node
/**
 * Download upstream VAFT from TwitchAdSolutions and write src/core/vaft.js
 * (userscript header stripped), then apply the ReYohoho local patches.
 *
 * The patches live HERE (not as manual edits in vaft.js) so that re-running
 * this script keeps them — running it always regenerates vaft.js as
 * "upstream + ReYohoho patches". If an anchor stops matching after an
 * upstream change, the script throws so the patch can be updated.
 *
 * ReYohoho patches:
 *   1. Add 'picture-by-picture' (pbp) to BackupPlayerTypes — an ad-free
 *      mini-player stream (capped at 360p) used ONLY during ad breaks as a
 *      fallback after the full-quality Source-tier backups. The main stream
 *      stays at full quality; VAFT swaps to a clean backup during an ad and
 *      auto-recovers when the ad clears (its native behaviour).
 *   2. Share ad/reload state with the independent player-recovery module;
 *      do not install a second general watchdog inside VAFT.
 *   3-5. Buffer-monitor readyState guard, PAUSE_ADS block, ad banner look.
 *   6. CLASS="twitch-trigger" counts as an ad only next to a non-live segment.
 *   7. MediaSequencer (src/core/media-sequencer.js) on the served media playlists.
 *   8. Experiment (off by default): no end-of-break reload after a clean backup.
 *   9. Propagate playlist read failures and refresh signed URLs without probing the old CDN.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'src', 'core', 'vaft.js');
const URL = 'https://github.com/ryanbr/TwitchAdSolutions/raw/refs/heads/master/vaft/vaft.user.js';

function fetch(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                fetch(res.headers.location).then(resolve, reject);
                return;
            }
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        }).on('error', reject);
    });
}

function stripUserscriptHeader(raw) {
    const lines = raw.split('\n');
    if (!lines[0].includes('UserScript')) {
        return raw.trim() + '\n';
    }
    const end = lines.findIndex((l) => l.includes('==/UserScript=='));
    if (end === -1) {
        throw new Error('Malformed userscript: missing ==/UserScript==');
    }
    let start = end + 1;
    while (start < lines.length && lines[start].trim() === '') start++;
    return lines.slice(start).join('\n').trim() + '\n';
}

// Replace exactly one occurrence of `find` (a literal string) with `repl`.
// Throws if the anchor is missing or not unique so patches fail loudly.
function replaceOnce(code, find, repl, name) {
    const idx = code.indexOf(find);
    if (idx === -1) {
        throw new Error(`ReYohoho patch anchor NOT FOUND: ${name}`);
    }
    if (code.indexOf(find, idx + find.length) !== -1) {
        throw new Error(`ReYohoho patch anchor NOT UNIQUE: ${name}`);
    }
    return code.slice(0, idx) + repl + code.slice(idx + find.length);
}

// Page-only bridge; the independent watchdog owns general recovery.
const PLAYER_RECOVERY_BRIDGE = `    // ReYohoho: share reload timing and ad state with the independent watchdog.
    if (window.__reyohohoPlayerRecovery) {
        window.__reyohohoPlayerRecovery.vaft = {
            state: playerBufferState,
            getPlayerAndState,
            isStripping: () => isActivelyStrippingAds
        };
    }
`;

function applyPlayerRecoveryPatches(code) {
    code = replaceOnce(code, '    hookWindowWorker();',
        PLAYER_RECOVERY_BRIDGE + '\n    hookWindowWorker();', 'player recovery bridge');
    const entry = "        const wasPaused = player.isPaused() || player.core?.paused;";
    code = replaceOnce(code, entry,
        "        if ((isReload || isPausePlay) && window.__reyohohoPlayerRecovery && !window.__reyohohoPlayerRecovery.canReload('vaft')) {\n            if (isReload) postTwitchWorkerMessage('ReloadSkipped');\n            return;\n        }\n" + entry, 'avoid competing watchdog recovery');
    code = replaceOnce(code,
        'if (!playerBufferState.weJustPaused || (Date.now() - playerBufferState.weJustPaused) > 2000)',
        'if ((!playerBufferState.weJustPaused || (Date.now() - playerBufferState.weJustPaused) > 2000) && !window.__reyohohoPlayerRecovery?.isProgrammaticPause?.(video))', 'recognize external programmatic pause');
    const setSrc = '            playerState.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: refreshToken });';
    code = replaceOnce(code, setSrc,
        "            window.__reyohohoPlayerRecovery?.noteReload('vaft');\n" + setSrc, 'publish VAFT reload');
    return code;
}

function applyWorkerCoexistencePatches(code) {
    code = replaceOnce(code,
        "                    isTwitchWorker = new URL(twitchBlobUrl).origin.endsWith('.twitch.tv');",
        "                    const parsed = new URL(twitchBlobUrl);\n                    isTwitchWorker = parsed.protocol === 'blob:' && /^https:\\/\\/(?:[^/]+\\.)?twitch\\.tv$/.test(parsed.origin) && options?.type !== 'module';",
        'classic Twitch blob workers only');
    code = replaceOnce(code,
        "const alreadyHooked = prefetchedWorkerJs.includes('hookWorkerFetch');",
        "const alreadyHooked = prefetchedWorkerJs.includes('/* reyohoho-vaft-worker-v1 */') || prefetchedWorkerJs.includes('hookWorkerFetch');",
        'recognize own and preexisting VAFT workers');
    code = replaceOnce(code, 'const newBlobStr = `\n',
        'const newBlobStr = `\n                    /* reyohoho-vaft-worker-v1 */\n                    ;(() => {\n                    if (self.__rteVaftWorkerHook) return;\n                    const previousFetch = self.fetch;\n                    try {\n',
        'isolate VAFT worker bindings');
    code = replaceOnce(code, '                    ${getWasmWorkerJs.toString()}\n', '', 'no second source loader in worker');
    code = replaceOnce(code, "                    const workerString = getWasmWorkerJs('${twitchBlobUrl.replaceAll(\"'\", \"%27\")}');\n", '', 'use prefetched worker source');
    code = replaceOnce(code,
        "                    // Guard the eval — malformed workerString shouldn't silently break\n                    // Twitch's player logic without a diagnostic. Worker stays alive on\n                    // throw (vaft hooks installed above), but Twitch's logic wouldn't run.\n                    try { eval(workerString); } catch (e) { console.error('[AD DEBUG] Worker eval failed — Twitch player logic not loaded:', e); }",
        "                    self.__rteVaftWorkerHook = true;\n                    } catch (error) {\n                        self.fetch = previousFetch;\n                        console.warn('[ReYohoho] VAFT worker bootstrap failed, using original fetch:', error);\n                    }\n                    })();\n                    // Keep the original script outside our lexical scope, including its directive prologue.\n                    (0, eval)(${JSON.stringify(prefetchedWorkerJs)});",
        'run original worker outside hook scope even if bootstrap fails');
    code = replaceOnce(code, '                twitchWorkers.length = 0;',
        "                try {\n                    this.__rteWorkerHooks = { ...this.__rteWorkerHooks, vaft: alreadyHooked ? 'preexisting' : 'injected' };\n                    window.__rteDiagnostics?.record('worker.hook', { workerId: this.__rteWorkerId, mode: 'vaft', action: this.__rteWorkerHooks.vaft });\n                } catch (_) {}\n                twitchWorkers.length = 0;",
        'attribute VAFT worker intervention');
    return code;
}

function applyPlaybackSafetyPatches(code) {
    code = replaceOnce(code,
        '                    if (crashed) return;\n                    crashed = true;',
        `                    if (crashed) return;
                    crashed = true;
                    const recovery = window.__reyohohoPlayerRecovery;
                    if (recovery ? !recovery.canReload('worker')
                        : playerBufferState.lastReloadAt && Date.now() - playerBufferState.lastReloadAt < 15000) return;`,
        'share worker crash reload cooldown');
    code = replaceOnce(code,
        "        const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);",
        "        const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);\n        const targetCodec = videoCodecFamily(resolutionInfo.Codecs);",
        'track the active backup codec');
    code = replaceOnce(code,
        "                const attributes = parseAttributes(encodingsLines[i]);\n                const resolution = attributes['RESOLUTION'];",
        "                const attributes = parseAttributes(encodingsLines[i]);\n                if (targetCodec !== 'unknown' && videoCodecFamily(attributes['CODECS']) !== targetCodec) continue;\n                const resolution = attributes['RESOLUTION'];",
        'reject incompatible backup codecs');
    code = replaceOnce(code, '        return closestResolutionUrl;',
        '        return matchedResolutionUrl || closestResolutionUrl;', 'keep matching backup resolution');
    code = replaceOnce(code,
        '                            const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, currentResolution);',
        '                            const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, currentResolution);\n                            if (!streamM3u8Url) continue;',
        'skip backups with no compatible variant');
    code = replaceOnce(code,
        "        const lines = textStr.split(/\\r?\\n/);\n        const newAdUrl = 'https://twitch.tv';",
        "        const lines = textStr.split(/\\r?\\n/);\n        // URI-only recovery cannot preserve an fMP4 fragment's initialization map.\n        const hasMap = lines.some(line => line.startsWith('#EXT-X-MAP:'));\n        if (hasMap) streamInfo.RecoverySegments = [];\n        const newAdUrl = 'https://twitch.tv';",
        'do not cache mapped fragments without initialization context');
    code = replaceOnce(code, '        if (liveSegments.length > 0) {',
        '        if (liveSegments.length > 0 && !hasMap) {', 'cache only unmapped recovery fragments');
    code = replaceOnce(code, '            if (streamInfo.RecoverySegments && streamInfo.RecoverySegments.length > 0) {',
        '            if (!hasMap && streamInfo.RecoverySegments && streamInfo.RecoverySegments.length > 0) {',
        'do not restore URI-only fragments under a new map');
    return code;
}

// Keep VAFT's channel and reload state, but never block a new master on
// another network round trip to a rendition from the previous source.
function applyPlaylistRecoveryPatches(code) {
    // Both playlist branches use a manually constructed Promise. The outer
    // catch must also receive asynchronous body and processing errors.
    const handler = '                            processAfter(response);';
    if (code.split(handler).length !== 3) throw new Error('Expected two VAFT playlist handlers');
    code = code.replaceAll(handler, '                            return processAfter(response);');

    const fetchStart = "                url = url.trimEnd();\n                if (url.endsWith('m3u8')) {";
    code = replaceOnce(code, fetchStart, `                url = url.trimEnd();
                // A server can send HTTP 200 and never finish the body. Bound live playlist
                // reads while retaining the player's own cancellation on source changes.
                const liveMaster = url.includes('/channel/hls/') && !url.includes('picture-by-picture');
                if ((liveMaster || StreamInfosByUrl[url]) && typeof AbortSignal !== 'undefined'
                    && AbortSignal.timeout && AbortSignal.any) {
                    const deadline = AbortSignal.timeout(8000);
                    const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
                    options = { ...options, signal };
                }
                if (!liveMaster && (url.endsWith('m3u8') || StreamInfosByUrl[url])) {`, 'bound live playlist reads');
    code = replaceOnce(code,
        "                } else if (url.includes('/channel/hls/') && !url.includes('picture-by-picture')) {",
        '                } else if (liveMaster) {', 'recognize masters without a query string');

    code = replaceOnce(code, String.raw`                                if (streamInfo != null && streamInfo.EncodingsM3U8 != null && (await realFetch(streamInfo.EncodingsM3U8.match(/^https:.*\.m3u8$/m)?.[0])).status !== 200) {
                                    // The cached encodings are dead (the stream probably restarted)
                                    streamInfo = null;
                                }
                                if (streamInfo == null || streamInfo.EncodingsM3U8 == null) {
                                    // Clear reload-pending flag from a prior stream session — without this,
                                    // a reload triggered on the previous channel bleeds into the new channel's
                                    // cooldown calculation, blocking legitimate end-of-break reloads.
                                    HasTriggeredPlayerReload = false;
                                    console.log('[AD DEBUG] New stream session — channel: ' + channelName + ', API: ' + (V2API ? 'v2' : 'v1'));
                                    StreamInfos[channelName] = streamInfo = createStreamInfo(channelName, encodingsM3u8, parsedUrl.search);`, String.raw`                                if (!encodingsM3u8.includes('#EXT-X-STREAM-INF:')) {
                                    resolve(new Response(encodingsM3u8));
                                    return;
                                }
                                if (streamInfo?.EncodingsM3U8 !== encodingsM3u8) {
                                    // Re-index the fresh signed URLs locally. The previous CDN can be unreachable.
                                    if (streamInfo?.EncodingsM3U8) {
                                        for (const old of streamInfo.EncodingsM3U8.split(/\r?\n/)) {
                                            if (StreamInfosByUrl[old] === streamInfo) delete StreamInfosByUrl[old];
                                        }
                                    }
                                    if (!streamInfo || streamInfo.LoggedOfflineTransition) {
                                        HasTriggeredPlayerReload = false;
                                        StreamInfos[channelName] = streamInfo = createStreamInfo(channelName, encodingsM3u8, parsedUrl.search);
                                    } else {
                                        streamInfo.EncodingsM3U8 = encodingsM3u8;
                                        streamInfo.UsherParams = parsedUrl.search;
                                        streamInfo.Urls = Object.create(null);
                                        streamInfo.ResolutionList = [];
                                        streamInfo.ModifiedM3U8 = null;
                                    }`, 'replace the cached rendition probe');
    return replaceOnce(code,
        "                                streamInfo.ReyohohoSequencer = null;// ReYohoho: a new player instance starts its numbering afresh",
        "                                if (!streamInfo.ModifiedM3U8) streamInfo.IsUsingModifiedM3U8 = false;\n" +
        "                                streamInfo.ReyohohoSequencer = null;// ReYohoho: a new player instance starts its numbering afresh",
        'drop incompatible master switch after a refresh');
}

function applyReyohohoPatches(code) {
    code = applyWorkerCoexistencePatches(code);
    code = applyPlaybackSafetyPatches(code);
    // Patch 1: add picture-by-picture (pbp) as an ad-break backup player type.
    // Placed AFTER the Source-tier backups so full-quality backups win first;
    // pbp is a 360p ad-free fallback tried before autoplay. VAFT's own backup
    // requests go through window.realFetch, so the upstream pbp nuke/rewrite in
    // the window fetch hook does not affect them.
    code = replaceOnce(
        code,
        "            'embed',//Source (unreliable — see note above)",
        "            'embed',//Source (unreliable — see note above)\n            'picture-by-picture',//ReYohoho: ad-free mini-player (360p) — only used during ad breaks, auto-recovers to full quality",
        'add pbp backup'
    );

    // Patch 2: coordinate with the independent page-level recovery module.
    code = applyPlayerRecoveryPatches(code);

    // Patch 3: tighten the buffer-monitor stall trigger. Upstream fires pause/play
    // when positionFrozen && bufferDuration < PlayerBufferingDangerZone, but on the
    // IVS player at the live edge a momentary lull (bufferDuration ~0.3-0.5s,
    // readyState=4) is normal. pause/play there triggers Twitch PAUSE_ADS and tears
    // the player down to t=0, cascading into repeated watchdog hard reloads. Require
    // a much thinner buffer (0.1s) AND readyState < 3 (no decodable frames buffered)
    // so only a genuinely drained, frozen player trips the fix.
    code = replaceOnce(
        code,
        "                            // same poll cadence; healthy thin-buffer feeds no longer trip it.\n                            (positionFrozen && bufferDuration < PlayerBufferingDangerZone)  &&",
        "                            // same poll cadence; healthy thin-buffer feeds no longer trip it.\n"
        + "                            // ReYohoho: 0.1s threshold — live-edge breathing at 0.3-0.5s is normal; pause/play\n"
        + "                            // there triggers Twitch PAUSE_ADS and leaves the player stuck at t=0.\n"
        + "                            // Also require readyState < 3: a HAVE_FUTURE_DATA+ element still has decodable\n"
        + "                            // frames, so the frozen position is a transient live-edge lull, not a real stall.\n"
        + "                            // Field log: pause/play fired at readyState=4 / bufferDuration=0.085 and tore the\n"
        + "                            // IVS player down to t=0, cascading into repeated watchdog hard reloads.\n"
        + "                            (positionFrozen && bufferDuration < 0.1 && (videoEl?.readyState ?? 0) < 3)  &&",
        'buffer-monitor readyState guard'
    );

    // Patch 4: block Twitch PAUSE_ADS requests. When the ad endpoint is otherwise
    // blocked, a PAUSE_ADS request fired on pause/play can wedge the player at a
    // black screen + Play button. Returning an empty 204 keeps playback intact.
    code = replaceOnce(
        code,
        "                if (url.includes('edge.ads.twitch.tv')) {\n                    const csaiType =",
        "                if (url.includes('edge.ads.twitch.tv')) {\n"
        + "                    if (url.includes('PAUSE_ADS')) {\n"
        + "                        console.log('[AD DEBUG] Blocked PAUSE_ADS request — pause ads break playback when ad endpoint is blocked');\n"
        + "                        return Promise.resolve(new Response('', { status: 204, statusText: 'No Content' }));\n"
        + "                    }\n"
        + "                    const csaiType =",
        'block PAUSE_ADS request'
    );

    // Patch 5: a small, quiet ad-block badge (logo mark + "Реклама скрыта" and
    // how: midroll, backup player type or stripping): translucent, muted, no
    // accent border, so it doesn't pull the eye off the stream. Styles stay
    // inline: the badge lives in the page and must look the same in every
    // build. Clicks pass through it.
    code = replaceOnce(
        code,
        "adBlockDiv.innerHTML = '<div class=\"player-adblock-notice\" style=\"color: white; background-color: rgba(0, 0, 0, 0.8); position: absolute; top: 0px; left: 0px; padding: 5px;\"><p></p></div>';",
        "adBlockDiv.innerHTML = '<div class=\"player-adblock-notice\" style=\"position: absolute; top: 8px; left: 8px; z-index: 10; display: flex; align-items: center; gap: 5px; padding: 3px 8px 3px 3px; border-radius: 9px; background: rgba(0, 0, 0, 0.5); color: rgba(255, 255, 255, 0.78); font: 500 11px/1.3 Inter, Roobert, Arial, sans-serif; white-space: nowrap; pointer-events: none;\">'\n"
        + "                    + '<span style=\"display: grid; place-items: center; width: 14px; height: 14px; border-radius: 4px; background: rgba(145, 71, 255, 0.85); flex-shrink: 0;\"><svg viewBox=\"0 0 20 20\" width=\"8\" height=\"8\" aria-hidden=\"true\"><path d=\"M7 4.8v10.4c0 .5.56.8.98.53l7.9-5.2a.63.63 0 0 0 0-1.06l-7.9-5.2A.63.63 0 0 0 7 4.8z\" fill=\"#fff\"/></svg></span>'\n"
        + "                    + '<p style=\"margin: 0;\"></p></div>';",
        'ReYohoho ad banner look'
    );
    code = replaceOnce(
        code,
        "adBlockDiv.P.textContent = 'Blocking' + (data.isMidroll ? ' midroll' : '') + ' ads' + (data.isStrippingAdSegments ? ' (stripping)' : '') + (data.activeBackupPlayerType ? ' (' + data.activeBackupPlayerType + ')' : '');",
        "adBlockDiv.P.textContent = 'Реклама скрыта' + (data.isMidroll ? ' · мидролл' : '') + (data.activeBackupPlayerType ? ' · резерв ' + data.activeBackupPlayerType : (data.isStrippingAdSegments ? ' · вырезаем' : ''));",
        'ReYohoho ad banner text'
    );
    // No banner on a small player (Twitch's corner mini player): it covered the picture.
    code = replaceOnce(
        code,
        "adBlockDiv.style.display = data.hasAds && playerBufferState.isLive ? 'block' : 'none';",
        "adBlockDiv.style.display = data.hasAds && playerBufferState.isLive && playerRootDiv.clientWidth >= 480 ? 'block' : 'none';",
        'no ad banner on a small player'
    );

    // Patch 6: CLASS="twitch-trigger" also rides clean live playlists after a
    // source switch (ReTwitch field logs, 2026-11). Counted as an ad on its own it
    // strips the prefetch hints (latency grows) and makes clean backups look
    // ad-laden (fallback to autoplay 360p). Alone it now counts only next to a
    // segment not tagged ",live"; every other signifier counts as before.
    code = replaceOnce(
        code,
        "    function hasAdTags(textStr) {\n        return AdSignifiers.some((s) => s && textStr.includes(s));\n    }",
        String.raw`    function hasAdTags(textStr) {
        // ReYohoho: twitch-trigger alone also rides clean live playlists, so it needs a non-",live" segment.
        const trigger = 'EXT-X-DATERANGE:CLASS="twitch-trigger"';
        if (AdSignifiers.some((s) => s && s !== trigger && textStr.includes(s))) return true;
        return textStr.includes(trigger) && /^#EXTINF:(?![^\n]*,live)/m.test(textStr);
    }`,
        'twitch-trigger needs a non-live segment'
    );

    // Patch 7: MediaSequencer (src/core/media-sequencer.js, port of ReTwitch's):
    // one numbering per master across the sources VAFT serves, DISCONTINUITY on
    // jumps, no replay of time already played. Runs on VAFT's finished media
    // playlist in the worker; off with localStorage reyohoho_media_sequencer=false;
    // any failure serves VAFT's playlist unchanged.
    const sequencerSource = fs.readFileSync(path.join(ROOT, 'src', 'core', 'media-sequencer.js'), 'utf8')
        .split('\nif (typeof module')[0];
    code = replaceOnce(
        code,
        '    // Hook fetch() in the worker scope to intercept m3u8 playlist requests and ad segments',
        sequencerSource + '\n'
        + '    // ReYohoho: feed VAFT\'s finished media playlist through the master\'s sequencer.\n'
        + '    function sequenceM3U8(url, textStr) {\n'
        + '        const streamInfo = StreamInfosByUrl[url];\n'
        + '        if (self.ReyohohoSequencerEnabled === false || !streamInfo || typeof textStr !== \'string\' || textStr.indexOf(\'#EXTINF\') === -1) {\n'
        + '            return textStr;\n'
        + '        }\n'
        + '        try {\n'
        + '            if (!streamInfo.ReyohohoSequencer) streamInfo.ReyohohoSequencer = createMediaSequencer(function (msg) { console.log(\'[ReYohoho] sequencer: \' + msg); });\n'
        + '            const sequencer = streamInfo.ReyohohoSequencer;\n'
        + '            return sequencer.rewrite(url, streamInfo.ActiveBackupPlayerType || \'primary\', textStr, !!streamInfo.IsShowingAd)\n'
        + '                || sequencer.last(url) || textStr;\n'
        + '        } catch (e) {\n'
        + '            console.log(\'[ReYohoho] sequencer failed, serving the VAFT playlist: \' + e);\n'
        + '            return textStr;\n'
        + '        }\n'
        + '    }\n'
        + '    // Hook fetch() in the worker scope to intercept m3u8 playlist requests and ad segments',
        'media sequencer definition'
    );
    code = replaceOnce(
        code,
        '                    ${processM3U8.toString()}',
        '                    ${processM3U8.toString()}\n'
        + '                    ${createMediaSequencer.toString()}\n'
        + '                    ${sequenceM3U8.toString()}',
        'media sequencer into the worker'
    );
    code = replaceOnce(
        code,
        '                    SoftReloadNoStrip = ${SoftReloadNoStrip};',
        '                    SoftReloadNoStrip = ${SoftReloadNoStrip};\n'
        + "                    self.ReyohohoSequencerEnabled = ${(function () { try { return localStorage.getItem('reyohoho_media_sequencer') !== 'false'; } catch (e) { return true; } })()};\n"
        + "                    self.ReyohohoSkipBreakReload = ${(function () { try { return localStorage.getItem('reyohoho_skip_break_reload') === 'true'; } catch (e) { return false; } })()};",
        'media sequencer toggles'
    );
    // Patch 8 (experiment, opt-in with localStorage reyohoho_skip_break_reload=true):
    // a break served from a clean backup ends in a hard player reload that guards
    // against A/V drift from mixed sources. The sequencer marks the switch back
    // with a DISCONTINUITY, so the player may cope without it. Kept: autoplay
    // (reload restores Source quality) and a swapped master (HEVC/AV1 -> AVC).
    code = replaceOnce(
        code,
        "console.log('[AD DEBUG] CSAI-only ad break (stripped 0) — clearing backup without player action');\n"
        + '                    streamInfo.IsUsingModifiedM3U8 = false;',
        "console.log('[AD DEBUG] CSAI-only ad break (stripped 0) — clearing backup without player action');\n"
        + '                    const reyohohoKeepPlaying = self.ReyohohoSkipBreakReload === true && self.ReyohohoSequencerEnabled !== false\n'
        + "                        && !streamInfo.IsUsingModifiedM3U8 && !!streamInfo.LastCommittedBackupPlayerType && streamInfo.LastCommittedBackupPlayerType !== 'autoplay';\n"
        + "                    if (reyohohoKeepPlaying) console.log('[ReYohoho] end-of-break reload skipped (experiment): the sequencer marks the switch back from ' + streamInfo.LastCommittedBackupPlayerType);\n"
        + '                    streamInfo.IsUsingModifiedM3U8 = false;',
        'skip end-of-break reload flag'
    );
    code = replaceOnce(
        code,
        '                    if (streamInfo.LastCommittedBackupPlayerType) {',
        '                    if (streamInfo.LastCommittedBackupPlayerType && !reyohohoKeepPlaying) {',
        'skip end-of-break reload'
    );
    code = replaceOnce(
        code,
        'resolve(new Response(await processM3U8(url, await response.text(), realFetch)));',
        'resolve(new Response(sequenceM3U8(url, await processM3U8(url, await response.text(), realFetch))));',
        'media sequencer on media playlists'
    );
    code = replaceOnce(
        code,
        '                                resolve(new Response(replaceServerTimeInM3u8(streamInfo.IsUsingModifiedM3U8 ? streamInfo.ModifiedM3U8 : streamInfo.EncodingsM3U8, serverTime)));',
        '                                streamInfo.ReyohohoSequencer = null;// ReYohoho: a new player instance starts its numbering afresh\n'
        + '                                resolve(new Response(replaceServerTimeInM3u8(streamInfo.IsUsingModifiedM3U8 ? streamInfo.ModifiedM3U8 : streamInfo.EncodingsM3U8, serverTime)));',
        'media sequencer reset per master'
    );

    return applyPlaylistRecoveryPatches(code);
}

async function main() {
    const raw = await fetch(URL);
    const versionMatch = raw.match(/@version\s+(\S+)/);
    const version = versionMatch ? versionMatch[1] : 'unknown';
    const header = [
        `// Upstream TwitchAdSolutions VAFT v${version}`,
        `// Source: ${URL}`,
        '// Do not edit manually — run: node scripts/sync-vaft.js',
        '// (this file = upstream + ReYohoho patches; patches are defined in scripts/sync-vaft.js)',
        ''
    ].join('\n');
    const body = applyReyohohoPatches(stripUserscriptHeader(raw));
    fs.writeFileSync(OUT, header + body);
    console.log(`Synced VAFT v${version} (+ ReYohoho patches) -> ${OUT}`);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
