#!/usr/bin/env node
/**
 * Self-check for the playlist server choice in the backgrounds: overloaded
 * ReYohoho servers are skipped, third-party ones take live playlists when no
 * ReYohoho server is usable. Runs the shipped constants.js + proxy-checker.js
 * against a stubbed fetch. Run: npm test
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const core = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'core', f), 'utf8');

// url prefix -> { status, body, delay?, bodyDelay? } ; anything else = network error
let routes = {};
const errors = [], aborts = [], requests = [], pendingProxyTimers = new Set();
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const waitFor = (delay, signal, url, phase) => new Promise((resolve, reject) => {
    let timer;
    const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        aborts.push({ url, phase, reason: signal?.reason });
        reject(abortError());
    };
    if (signal?.aborted) return abort();
    timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
    }, delay);
    signal?.addEventListener('abort', abort, { once: true });
});
const trackedSetTimeout = (fn, delay, ...args) => {
    let id = setTimeout(() => {
        pendingProxyTimers.delete(id);
        fn(...args);
    }, delay);
    pendingProxyTimers.add(id);
    return id;
};
const trackedClearTimeout = (id) => {
    pendingProxyTimers.delete(id);
    clearTimeout(id);
};
const ctx = vm.createContext({
    console: { log() {}, warn() {}, error(...args) { errors.push(args); } },
    AbortController, setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout, Date,
    fetch: async (url, { signal, headers } = {}) => {
        requests.push({ url, at: Date.now(), headers });
        const key = Object.keys(routes).find((k) => url.startsWith(k));
        if (!key) throw new TypeError('NetworkError');
        const r = routes[key];
        if (r.delay) await waitFor(r.delay, signal, url, 'fetch');
        if (signal?.aborted) {
            aborts.push({ url, phase: 'fetch', reason: signal.reason });
            throw abortError();
        }
        const read = async (phase, parse) => {
            if (r.bodyDelay) await waitFor(r.bodyDelay, signal, url, phase);
            if (signal?.aborted) {
                aborts.push({ url, phase, reason: signal?.reason });
                throw abortError();
            }
            return parse(r.body);
        };
        return {
            ok: r.status >= 200 && r.status < 300,
            status: r.status,
            text: () => read('text', (body) => body),
            json: () => read('json', JSON.parse)
        };
    }
});
vm.runInContext(core('constants.js') + '\n' + core('proxy-checker.js') + '\n' + core('ui-panel.js')
    + '\nthis.api = { checkSingleProxy, checkProxyProvider, findAvailableProxy, findLiveProvider, getProxyProvider, proxyServersFor, fallbackNotice };', ctx);
const { checkSingleProxy, checkProxyProvider, findAvailableProxy, findLiveProvider, getProxyProvider, proxyServersFor, fallbackNotice } = ctx.api;

const status = (inflight) => ({ status: 200, body: JSON.stringify({ overload: { maxInflight: 64, inflight } }) });
const master = { status: 200, body: '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,FRAME-RATE=60\nhttps://cdn/1080.m3u8\n' };
const P4 = 'https://proxy4.rte.net.ru/', P7 = 'https://proxy7.rte.net.ru/', P8 = 'https://proxy8.rte.net.ru/';
const auto = getProxyProvider('auto'), p4 = getProxyProvider('proxy4'), p5 = getProxyProvider('proxy5'), lumEu = getProxyProvider('luminous-eu'), lumEu2 = getProxyProvider('luminous-eu2');

(async () => {
    routes = { [P4 + 'proxy/status']: status(3) };
    assert.strictEqual(await findAvailableProxy(proxyServersFor(p5)), P4, 'unavailable selected server falls back to the automatic server list');
    routes = { [P4 + 'proxy/status']: status(3), [p5.base + 'proxy/status']: status(1) };
    assert.strictEqual(await findAvailableProxy(proxyServersFor(p5)), p5.base, 'available selected server retains priority');
    routes = { [P4 + 'proxy/status']: status(3) };
    assert.strictEqual(await checkSingleProxy(P4), true, 'idle server is usable');
    routes = { [P4 + 'proxy/status']: status(60) };
    assert.strictEqual(await checkSingleProxy(P4), false, 'server near the in-flight cap is skipped');
    routes = { [P4 + 'proxy/status']: { status: 502, body: 'Bad Gateway' } };
    assert.strictEqual(await checkSingleProxy(P4), false, 'HTTP error = unusable');
    routes = { [P4 + 'proxy/status']: { status: 200, body: '{}' } };
    assert.strictEqual(await checkSingleProxy(P4), true, 'server without overload stats is usable');

    requests.length = 0;
    routes = { [P4 + 'proxy/status']: status(64), [P7 + 'proxy/status']: status(1) };
    assert.strictEqual(await findAvailableProxy([P4, P7]), P7, 'overloaded first server falls through to the next');
    const p4Start = requests.find((request) => request.url.startsWith(P4));
    const p7Start = requests.find((request) => request.url.startsWith(P7));
    assert(p7Start.at - p4Start.at >= 90, 'fallback probe starts about 100ms after the preferred probe');
    requests.length = 0;
    routes = { [P4 + 'proxy/status']: status(1), [P7 + 'proxy/status']: status(1) };
    assert.strictEqual(await findAvailableProxy([P4, P7]), P4, 'a quick preferred server wins');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.strictEqual(requests.filter((request) => request.url.startsWith(P7)).length, 0, 'quick selection cancels queued fallback probes');

    let added = 0, removed = 0;
    const external = new AbortController();
    const add = external.signal.addEventListener.bind(external.signal);
    const remove = external.signal.removeEventListener.bind(external.signal);
    external.signal.addEventListener = (...args) => { added++; return add(...args); };
    external.signal.removeEventListener = (...args) => { removed++; return remove(...args); };
    errors.length = aborts.length = 0;
    routes = { [P4 + 'proxy/status']: { ...status(1), bodyDelay: 50 } };
    const externallyCancelled = checkSingleProxy(P4, 1000, external.signal);
    setTimeout(() => external.abort(), 5);
    assert.strictEqual(await externallyCancelled, false, 'external cancellation makes a probe unavailable');
    assert.strictEqual(errors.length, 0, 'external cancellation is not logged as an error');
    assert.strictEqual(added, 1, 'external cancellation listener is attached once');
    assert.strictEqual(removed, 1, 'external cancellation listener is removed');
    assert.strictEqual(pendingProxyTimers.size, 0, 'externally cancelled probe clears its timeout');

    let summaries = [];
    errors.length = aborts.length = 0;
    routes = {
        [P4 + 'proxy/status']: { ...status(1), bodyDelay: 150 },
        [P7 + 'proxy/status']: { ...status(1), bodyDelay: 150 }
    };
    assert.strictEqual(await findAvailableProxy([P4, P7], (summary) => summaries.push(summary)), P4, 'higher-priority available server is selected');
    assert.strictEqual(summaries.length, 1, 'selection summary is reported once');
    assert.strictEqual(summaries[0].selected, P4, 'selection summary names the selected server');
    assert.strictEqual(summaries[0].failed, 0, 'selection summary excludes cancelled spare checks');
    const cancelledBody = aborts.find(({ url, phase }) => url.startsWith(P7) && phase === 'json');
    assert(cancelledBody, 'selection cancellation aborts an in-progress response-body read');
    assert.strictEqual(cancelledBody.reason, 'rte-proxy-selected', 'selection cancellation carries the diagnostics sentinel');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.strictEqual(errors.length, 0, 'intentional spare-check cancellation is not logged');
    assert.strictEqual(pendingProxyTimers.size, 0, 'selection cancellation clears every probe timeout');

    errors.length = aborts.length = 0;
    summaries = [];
    routes = {
        [P7 + 'proxy/status']: status(1),
        [P8 + 'proxy/status']: { ...status(1), bodyDelay: 50 }
    };
    assert.strictEqual(await findAvailableProxy([P4, P7, P8], (summary) => summaries.push(summary)), P7, 'network failure of a higher-priority candidate falls back');
    assert.strictEqual(errors.length, 1, 'higher-priority network failure remains logged before fallback selection');
    assert(String(errors[0][0]).includes(P4), 'network failure log identifies the required higher-priority candidate');
    assert.strictEqual(summaries[0].failed, 1, 'selection summary counts awaited failures before fallback');

    errors.length = 0;
    routes = { [P4 + 'proxy/status']: { ...status(1), bodyDelay: 50 } };
    assert.strictEqual(await checkSingleProxy(P4, 5), false, 'a probe times out when its own timeout expires');
    assert.strictEqual(errors.length, 1, 'a real probe timeout remains logged');
    assert.strictEqual(errors[0][1], 'AbortError', 'timeout logging remains distinguishable from selection cancellation');

    errors.length = 0;
    routes = {
        [P4 + 'proxy/status']: { ...status(1), bodyDelay: 3100 },
        [P7 + 'proxy/status']: status(1)
    };
    assert.strictEqual(await findAvailableProxy([P4, P7]), P7, 'a fallback is selected after the preferred probe times out');
    assert.strictEqual(errors.length, 1, 'preferred probe timeout remains logged before fallback');

    summaries = [];
    routes = { [P4 + 'proxy/status']: status(60), [P7 + 'proxy/status']: status(64) };
    assert.strictEqual(await findAvailableProxy([P4, P7], (summary) => summaries.push(summary)), null, 'all unusable candidates return null');
    assert.strictEqual(summaries[0].selected, null, 'failed selection summary has no server');
    assert.strictEqual(summaries[0].failed, 2, 'failed selection summary counts all awaited candidates');
    routes = { [P4 + 'proxy/status']: status(1) };
    assert.strictEqual(await findAvailableProxy([P4], () => { throw new Error('diagnostics failed'); }), P4, 'a reporting callback cannot affect routing');

    routes = { [P4]: master, 'https://eu.luminous.dev/': master };
    assert.strictEqual((await checkProxyProvider(p4, 'fixture', 'fixture-auth')).ok, true);
    assert.strictEqual(requests.at(-1).headers['X-Auth-Token'], 'fixture-auth', 'the third argument remains authentication, not a cancellation signal');
    await checkProxyProvider(lumEu, 'fixture', 'fixture-auth');
    assert.strictEqual(requests.at(-1).headers['X-Auth-Token'], undefined, 'third-party probes still never receive the user token');
    aborts.length = 0;
    routes = { 'https://eu.luminous.dev/': { ...master, bodyDelay: 150 }, 'https://eu2.luminous.dev/': { ...master, bodyDelay: 150 } };
    assert.strictEqual(await findLiveProvider(auto, null), lumEu);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(aborts.some(a => a.url.startsWith('https://eu2.luminous.dev/') && a.phase === 'text' && a.reason === 'rte-proxy-selected'), 'unused live-provider response bodies receive intentional cancellation');
    assert.strictEqual(pendingProxyTimers.size, 0, 'live-provider selection clears probe timeouts and queued starts');

    // auto, ReYohoho usable: no third-party at all
    routes = { 'https://eu.luminous.dev/': master };
    assert.strictEqual(await findLiveProvider(auto, P4), null, 'auto with a ReYohoho server keeps live on it');
    // auto, no ReYohoho: first answering third-party, a down one skipped
    requests.length = 0;
    routes = { 'https://eu.luminous.dev/': { status: 503, body: '' }, 'https://eu2.luminous.dev/': master };
    assert.strictEqual(await findLiveProvider(auto, null), lumEu2, 'auto falls back to the first answering third-party');
    const euStart = requests.find((request) => request.url.startsWith('https://eu.luminous.dev/'));
    const eu2Start = requests.find((request) => request.url.startsWith('https://eu2.luminous.dev/'));
    assert(eu2Start.at - euStart.at >= 90, 'live-provider fallback probe is staggered');
    requests.length = 0;
    routes = { 'https://eu.luminous.dev/': master, 'https://eu2.luminous.dev/': master };
    assert.strictEqual(await findLiveProvider(auto, null), lumEu, 'quick preferred live provider wins');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.strictEqual(requests.filter((request) => request.url.startsWith('https://eu2.luminous.dev/')).length, 0, 'quick live selection cancels queued fallback probes');
    routes = { 'https://eu.luminous.dev/': { status: 404, body: '' } };
    assert.strictEqual(await findLiveProvider(auto, null), lumEu, 'a 4xx answer (probe channel offline) still counts as up');
    routes = { 'https://eu.luminous.dev/': { status: 403, body: '' }, 'https://eu2.luminous.dev/': { status: 429, body: '' }, 'https://as.luminous.dev/': master };
    assert.strictEqual(await findLiveProvider(auto, null), getProxyProvider('luminous-as'), '403 / 429 = the provider won\'t serve us');
    routes = {};
    assert.strictEqual(await findLiveProvider(auto, null), null, 'nothing answers = Twitch directly');
    // picked third-party
    routes = { 'https://eu2.luminous.dev/': master, 'https://eu.luminous.dev/': master };
    assert.strictEqual(await findLiveProvider(lumEu2, P4), lumEu2, 'picked third-party while it answers');
    assert.strictEqual(await findLiveProvider(lumEu2, null), lumEu2, 'picked third-party goes first in the fallback order');
    routes = { 'https://eu.luminous.dev/': master };
    assert.strictEqual(await findLiveProvider(lumEu2, P4), null, 'picked third-party down -> ReYohoho takes live');
    assert.strictEqual(await findLiveProvider(lumEu2, null), lumEu, 'picked third-party down, no ReYohoho -> another third-party');

    // Panel notice: silent while the pick is served, names the route otherwise
    assert.strictEqual(fallbackNotice(auto, p4, 'active'), '', 'auto on a ReYohoho server');
    assert.strictEqual(fallbackNotice(p5, p5, 'active'), '', 'picked server in use');
    assert.strictEqual(fallbackNotice(lumEu, lumEu, 'active'), '', 'picked third-party in use');
    assert.strictEqual(fallbackNotice(p5, undefined, 'checking'), '', 'nothing while checking');
    assert.strictEqual(fallbackNotice(p5, p4, 'active'), 'proxy5 недоступен · получаем плейлист через proxy4');
    assert.strictEqual(fallbackNotice(p5, lumEu, 'active'), 'proxy5 недоступен · получаем плейлист через Luminous EU · Drops не засчитываются');
    assert.strictEqual(fallbackNotice(auto, lumEu, 'active'), 'Серверы ReYohoho недоступны · получаем плейлист через Luminous EU · Drops не засчитываются');
    assert.strictEqual(fallbackNotice(lumEu, p4, 'active'), 'Luminous EU недоступен · получаем плейлист через proxy4');
    assert.strictEqual(fallbackNotice(auto, undefined, 'direct'), 'Все прокси недоступны · получаем плейлист напрямую через Twitch');
    assert.strictEqual(fallbackNotice(p5, undefined, 'direct'), 'Все прокси недоступны · получаем плейлист напрямую через Twitch');

    console.log('proxy-selfcheck: ok');
})().catch((e) => { console.error(e); process.exit(1); });
