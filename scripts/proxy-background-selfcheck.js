#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let resets = 0;
const createTabRoutes = () => ({ async reset() { resets++; }, lookup() { return null; } });
const { getTwitchAuthCookie } = require('../src/core/proxy-checker');
const { PROXY_SERVERS, getProxyProvider, canSendTwitchAuth, proxyServersFor } = require('../src/core/constants');
const { createDiagnosticRecorder, recordDiagnosticProxyCheck } = require('../src/core/diagnostics');

(async () => {
    for (const readableOrigin of ['https://www.twitch.tv/', 'https://twitch.tv/']) {
        const calls = [];
        const cookie = await getTwitchAuthCookie({ async get({ url }) {
            calls.push(url);
            if (url !== readableOrigin) throw Error('No host permissions');
            return { value: 'fixture-auth' };
        } });
        assert.equal(cookie.value, 'fixture-auth', 'either granted host can supply auth');
        assert(calls.includes(readableOrigin));
    }
    const empty = await getTwitchAuthCookie({ async get({ url }) {
        if (url.includes('www.')) return null;
        throw Error('No root access');
    } });
    assert.equal(empty, null, 'an anonymous readable www jar does not become a root permission error');
    const rootCookie = await getTwitchAuthCookie({ async get({ url }) {
        return url.includes('www.') ? null : { value: 'root-only-fixture' };
    } });
    assert.equal(rootCookie.value, 'root-only-fixture', 'host-only root cookie is found after an empty www jar');
    await assert.rejects(getTwitchAuthCookie({ async get() { throw Error('No host permissions'); } }), /No host permissions/);
    const accessEvents = [];
    globalThis.__rteDiagnostics = { record(type, data) { accessEvents.push({ type, data }); } };
    const permissions = { async contains(query) { return query.permissions ? true : query.origins[0].includes('www.'); } };
    for (const mode of ['anonymous', 'denied', 'www-empty-root-denied', 'present']) {
        const lookup = getTwitchAuthCookie({ async get({ url }) {
            if (mode === 'denied' || (mode === 'www-empty-root-denied' && !url.includes('www.'))) throw Error('fixture-private-error');
            return mode === 'present' ? { value: 'fixture-private-session' } : null;
        } }, permissions);
        if (mode === 'denied') await assert.rejects(lookup);
        else await lookup;
        const state = accessEvents.at(-1).data;
        assert.equal(state.result, mode === 'present' ? 'present' : mode === 'denied' ? 'unreadable' : 'absent');
        assert.equal(state.apiGranted, true);
        assert.deepEqual(state.origins.map(o => o.granted), [true, false]);
        assert.deepEqual(state.origins.map(o => o.lookup), mode === 'present' ? ['present', 'not-checked']
            : mode === 'denied' ? ['error', 'error'] : mode === 'anonymous' ? ['absent', 'absent'] : ['absent', 'error']);
        assert(!JSON.stringify(state).includes('fixture-private'), 'only fixed outcomes enter diagnostics');
    }
    delete globalThis.__rteDiagnostics;
    const source = fs.readFileSync(path.join(__dirname, '../src/platform/chromium/background.js'), 'utf8');
    const rules = new Map([[1, { id: 1 }]]), cookieUrls = [], errors = [];
    let failNext = false, active = 0, maxActive = 0;
    const listener = { addListener() {} };
    const chrome = {
        storage: { local: { async get() { return {}; }, async set() {} }, onChanged: listener },
        runtime: { onMessage: listener, onStartup: listener, onInstalled: listener },
        webNavigation: { onBeforeNavigate: listener, onHistoryStateUpdated: listener },
        cookies: { async get({ url }) { cookieUrls.push(url); await new Promise(setImmediate); return { value: 'fixture-auth' }; } },
        declarativeNetRequest: {
            async getDynamicRules() { active++; maxActive = Math.max(active, maxActive); return [...rules.values()]; },
            async updateDynamicRules({ removeRuleIds, addRules = [] }) {
                active--;
                if (failNext) { failNext = false; throw Error('fixture DNR failure'); }
                const next = new Map(rules);
                for (const id of removeRuleIds) next.delete(id);
                for (const rule of addRules) {
                    if (next.has(rule.id)) throw Error(`Rule with id ${rule.id} does not have a unique ID.`);
                    next.set(rule.id, rule);
                }
                rules.clear(); for (const [id, rule] of next) rules.set(id, rule);
            }
        }
    };
    const ctx = vm.createContext({ chrome, createTabRoutes, getTwitchAuthCookie, canSendTwitchAuth, console: { log() {}, warn() {}, error(...args) { errors.push(args); } },
        recordDiagnosticProxyCheck: () => null,
        getProxyProvider: () => ({ id: 'auto' }), proxyServersFor: () => [],
        findAvailableProxy: async () => 'https://proxy.invalid/', findLiveProvider: async () => null,
        RUSSIA_ONLY_FETCH_INTERVAL: 60000, CHECK_INTERVAL: 30000, setTimeout });
    vm.runInContext(source.slice(0, source.indexOf('// Initialize')) + `
        russiaOnlyChannelsSet = new Set(['fixture_channel']);
        lastRussiaOnlyRefreshAt = Date.now();
        this.state = () => ({ status: proxyStatus, rulesActive });
    `, ctx);
    const results = await Promise.all([
        ctx.updateProxyRules(true, 'https://proxy.invalid/'),
        ctx.updateProxyRules(true, 'https://proxy.invalid/')
    ]);
    assert.deepEqual(results, [true, true], 'concurrent replacements both succeed');
    assert.equal(maxActive, 1, 'read/replace cycles cannot overlap');
    assert.deepEqual([...rules.keys()], [1, 100]);
    assert(cookieUrls.every(url => url === 'https://www.twitch.tv/'), 'read cookies at the granted page origin');
    assert.equal(errors.length, 0);

    await ctx.updateProxyRules(true, PROXY_SERVERS[0]);
    assert.match(rules.get(1).action.redirect.regexSubstitution, /auth=fixture-auth/);
    await ctx.updateProxyRules(true, 'https://proxy16.eventlab.dev/');
    assert.doesNotMatch(rules.get(1).action.redirect.regexSubstitution, /auth=|fixture-auth/);

    failNext = true;
    const recovered = await Promise.all([
        ctx.updateProxyRules(true, 'https://proxy.invalid/'),
        ctx.updateProxyRules(true, 'https://proxy.invalid/')
    ]);
    assert.deepEqual(recovered, [false, true], 'failed replacement releases the queue');
    assert.equal(ctx.state().status, 'active', 'a queued successful replacement clears an earlier error');
    assert.equal(rules.size, 2, 'an atomic failed update does not destroy the previous route');
    failNext = true;
    vm.runInContext('lastCheckTime = 0;', ctx);
    await ctx.checkAndUpdateProxy();
    assert.equal(ctx.state().status, 'error', 'failed DNR update is never advertised as active');
    vm.runInContext('lastCheckTime = 0;', ctx);
    await ctx.checkAndUpdateProxy();
    assert.equal(ctx.state().status, 'active', 'subsequent selection can recover');
    assert.equal(await ctx.updateProxyRules(false, null), true);
    assert.equal(rules.size, 0);
    assert.equal(ctx.state().rulesActive, false);

    let finishProbe;
    ctx.findAvailableProxy = () => new Promise(resolve => { finishProbe = resolve; });
    vm.runInContext('lastCheckTime = 0; extensionEnabled = true;', ctx);
    const probing = ctx.checkAndUpdateProxy();
    vm.runInContext('extensionEnabled = false;', ctx);
    const disabling = ctx.checkAndUpdateProxy();
    finishProbe('https://proxy.invalid/');
    await Promise.all([probing, disabling]);
    assert.equal(rules.size, 0, 'a probe finishing after disable cannot re-enable DNR');
    assert.equal(ctx.state().rulesActive, false);

    let finishCookie;
    ctx.findAvailableProxy = async () => 'https://proxy.invalid/';
    chrome.cookies.get = () => new Promise(resolve => { finishCookie = resolve; });
    vm.runInContext('lastCheckTime = 0; extensionEnabled = true;', ctx);
    const readingCookie = ctx.checkAndUpdateProxy();
    await new Promise(setImmediate);
    vm.runInContext('extensionEnabled = false;', ctx);
    const disableDuringCookie = ctx.checkAndUpdateProxy();
    finishCookie({ value: 'fixture-auth' });
    await Promise.all([readingCookie, disableDuringCookie]);
    assert.equal(rules.size, 0, 'disable also wins over a pending cookie read');
    chrome.cookies.get = async ({ url }) => { cookieUrls.push(url); return { value: 'fixture-auth' }; };

    const firefoxSource = fs.readFileSync(path.join(__dirname, '../src/platform/firefox/background.js'), 'utf8');
    const begin = firefoxSource.indexOf('let proxyRulesUpdate =');
    const end = firefoxSource.indexOf('\nasync function checkAndUpdateProxy(', begin);
    const firefox = vm.createContext({ createTabRoutes, recordDiagnosticProxyCheck: () => null, getTwitchAuthCookie, console: { log() {}, error() {} }, proxyStatus: 'checking', proxyListener: null, extensionEnabled: true, lastCheckTime: 0,
        createProxyListener: () => () => {},
        api: { cookies: chrome.cookies, webRequest: { onBeforeRequest: { addListener() {}, removeListener() {} } } } });
    vm.runInContext(firefoxSource.slice(begin, end), firefox);
    assert.equal(await firefox.updateProxyRules(true), true);
    assert.equal(cookieUrls.at(-1), 'https://www.twitch.tv/');
    firefox.api.webRequest.onBeforeRequest.addListener = () => { throw Error('fixture listener failure'); };
    assert.equal(await firefox.updateProxyRules(true), false);
    assert.equal(firefox.proxyStatus, 'error');
    const firefoxRoutes = new Set();
    firefox.api.webRequest.onBeforeRequest.addListener = fn => firefoxRoutes.add(fn);
    firefox.api.webRequest.onBeforeRequest.removeListener = fn => firefoxRoutes.delete(fn);
    Object.assign(firefox, { proxyCheckInProgress: false, currentProxyUrl: null, lastAvailableProxy: null, liveProvider: null, proxyProvider: { id: 'auto' },
        CHECK_INTERVAL: 30000, proxyServersFor: () => [], findLiveProvider: async () => null,
        findAvailableProxy: () => new Promise(resolve => { finishProbe = resolve; }) });
    vm.runInContext(firefoxSource.slice(end, firefoxSource.indexOf('// Message listener', end)), firefox);
    const firefoxProbing = firefox.checkAndUpdateProxy();
    firefox.extensionEnabled = false;
    const firefoxDisabling = firefox.checkAndUpdateProxy();
    finishProbe('https://proxy.invalid/');
    await Promise.all([firefoxProbing, firefoxDisabling]);
    assert.equal(firefoxRoutes.size, 0, 'a probe finishing after disable cannot re-enable the Firefox listener');
    for (const backgroundSource of [source, firefoxSource]) {
        const store = { proxyProvider: 'auto', lastAvailableProxy: PROXY_SERVERS[1] };
        const orders = [];
        function restarted() {
            const api = {
                storage: { local: { async get() { return { ...store }; }, async set(values) { Object.assign(store, values); } }, onChanged: listener },
                runtime: { onMessage: listener, onStartup: listener, onInstalled: listener },
                webNavigation: { onBeforeNavigate: listener, onHistoryStateUpdated: listener },
                webRequest: { onBeforeRequest: { addListener() {}, removeListener() {} } },
                cookies: { async get() { return null; } },
                declarativeNetRequest: { async getDynamicRules() { return []; }, async updateDynamicRules() {} }
            };
            const context = vm.createContext({ chrome: api, createTabRoutes, console: { log() {}, warn() {}, error() {} },
                PROXY_SERVERS, getProxyProvider, canSendTwitchAuth, proxyServersFor, getTwitchAuthCookie, recordDiagnosticProxyCheck,
                __rteDiagnostics: createDiagnosticRecorder('background'), CHECK_INTERVAL: 30000,
                RUSSIA_ONLY_FETCH_INTERVAL: 60000, setTimeout, setInterval() {},
                findAvailableProxy: async (order, report) => { orders.push([...order]); report({ selected: order[0], failed: 0 }); return order[0]; },
                findLiveProvider: async () => null });
            vm.runInContext(backgroundSource.slice(0, backgroundSource.indexOf('// Initialize')) + `
                lastRussiaOnlyRefreshAt = Date.now();
                this.selectionState = () => ({ status: proxyStatus, check: globalThis.__rteDiagnostics.proxyCheck });
                this.forceCheck = () => { lastCheckTime = 0; return checkAndUpdateProxy(); };
            `, context);
            return context;
        }
        let background = restarted();
        await background.loadExtensionState();
        await background.checkAndUpdateProxy();
        assert.equal(orders.at(-1)[0], PROXY_SERVERS[1], 'auto tries its persisted server first after restart');
        assert.equal(background.selectionState().check.observe, false, 'an unchanged healthy route is not a recovery attempt');
        background.findAvailableProxy = async (order, report) => { report({ selected: PROXY_SERVERS[0], failed: 1 }); return PROXY_SERVERS[0]; };
        await background.forceCheck();
        assert.equal(store.lastAvailableProxy, PROXY_SERVERS[0], 'auto persists a newly selected fallback');
        assert.equal(background.selectionState().check.observe, true, 'fallback requests playback confirmation');
        assert.equal(background.selectionState().check.failed, 1, 'selection failure count reaches content status');
        assert.equal(background.selectionState().check.status, 'active');
        background = restarted();
        await background.loadExtensionState();
        await background.checkAndUpdateProxy();
        assert.equal(orders.at(-1)[0], PROXY_SERVERS[0], 'the next background starts with the newly remembered server');
        background.findLiveProvider = async () => ({ id: 'fixture-live' });
        await background.forceCheck();
        assert.equal(background.selectionState().check.changed, true, 'a live-only route change is not hidden by an unchanged base');
        const before = resets;
        background.findAvailableProxy = async () => null;
        background.findLiveProvider = async () => null;
        await background.forceCheck();
        assert.equal(resets, before + 1, 'direct mode clears old per-tab overrides');
        assert.equal(background.selectionState().status, 'direct');
        store.proxyProvider = 'proxy5';
        background = restarted();
        await background.loadExtensionState();
        await background.checkAndUpdateProxy();
        assert.equal(orders.at(-1)[0], getProxyProvider('proxy5').base, 'manual choice overrides the auto cache');
        assert.equal(store.lastAvailableProxy, PROXY_SERVERS[0], 'manual mode does not replace the remembered auto server');
        store.proxyProvider = 'auto'; store.lastAvailableProxy = 'https://untrusted.invalid/';
        background = restarted();
        await background.loadExtensionState();
        await background.checkAndUpdateProxy();
        assert.equal(orders.at(-1)[0], PROXY_SERVERS[0], 'an unknown stored URL cannot become a probe target');
    }
    const header = fs.readFileSync(path.join(__dirname, '../src/platform/userscript/header.js'), 'utf8');
    const userscriptCheck = header.slice(header.indexOf('(async function findBestProxy()'), header.lastIndexOf('\n})();'));
    assert(userscriptCheck.startsWith('(async function findBestProxy()') && userscriptCheck.trimEnd().endsWith('})();'));
    for (const [savedProvider, cached, selected, expectedFirst, expectedCache] of [
        [{}, PROXY_SERVERS[1], PROXY_SERVERS[1], PROXY_SERVERS[1], PROXY_SERVERS[1]],
        [{ id: 'auto' }, PROXY_SERVERS[1], PROXY_SERVERS[0], PROXY_SERVERS[1], PROXY_SERVERS[0]],
        [getProxyProvider('proxy5'), PROXY_SERVERS[1], getProxyProvider('proxy5').base, getProxyProvider('proxy5').base, PROXY_SERVERS[1]],
        [{ id: 'auto' }, 'https://untrusted.invalid/', PROXY_SERVERS[0], PROXY_SERVERS[0], PROXY_SERVERS[0]],
        [{ id: 'auto' }, PROXY_SERVERS[1], null, PROXY_SERVERS[1], PROXY_SERVERS[1]]
    ]) {
        const values = new Map([['reyohoho_last_available_proxy', cached]]);
        let first;
        const updates = [];
        const context = vm.createContext({ defaultRoute: null, setRoute: base => updates.push(base),
            workerRoutes: PROXY_SERVERS.map(base => ({base, id: new URL(base).hostname.split('.')[0]})),
            extensionEnabled: true, savedProvider, proxyRoute: '', liveRoute: '',
            localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) },
            getProxyProvider, proxyServersFor, recordDiagnosticProxyCheck, __rteDiagnostics: createDiagnosticRecorder('main'),
            findAvailableProxy: async (order, report) => { first = order[0]; report({ selected, failed: 0 }); return selected; },
            findLiveProvider: async () => null, console: { log() {} } });
        await vm.runInContext(userscriptCheck, context);
        assert.equal(updates.length, 1);
        assert.equal(updates[0], selected || '');
        assert.equal(context.defaultRoute.base, selected || '');
        assert.equal(first, expectedFirst, 'userscript honors cached auto preference but not over a manual choice');
        assert.equal(values.get('reyohoho_last_available_proxy'), expectedCache, 'userscript remembers auto success, including default settings, but keeps it after failure');
    }
    console.log('proxy-background-selfcheck: ok (serialized updates, disable races, failure recovery, cookie origins, persistent auto preference on all platforms)');
})().catch(error => { console.error(error); process.exitCode = 1; });
