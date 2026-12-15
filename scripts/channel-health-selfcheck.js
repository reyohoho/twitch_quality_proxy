#!/usr/bin/env node
// Run production checks against two simultaneous channels with opposite quality order.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
const core = ['constants', 'proxy-checker', 'route-health', 'tab-routes', 'ui-panel']
    .map(name => read('core/' + name + '.js')).join('\n');
const firefox = read('platform/firefox/background.js');
const firefoxListener = firefox.slice(firefox.indexOf('function createProxyListener'), firefox.indexOf('let proxyRulesUpdate'));
const payload = crypto.createHash('shake256', {outputLength:51200}).update('rte-quality/proxy/transfer/v1').digest();
let now = 10000000;
const calls = [];
const rules = new Map();
let closeTab, navigate, accountChanged, rewrites = 0;
const api = {
    runtime: { id: 'fixture' },
    tabs: { onRemoved: { addListener(fn) { closeTab = fn; } }, async query() { return []; } },
    webNavigation: { onHistoryStateUpdated: { addListener(fn) { navigate = fn; } } },
    cookies: { onChanged: { addListener(fn) { accountChanged = fn; } }, async get() { return {value:'account-fixture'}; } },
    declarativeNetRequest: {
        async getSessionRules() { return [...rules.values()]; },
        async updateSessionRules({ removeRuleIds, addRules = [] }) {
            removeRuleIds.forEach(id => rules.delete(id));
            addRules.forEach(rule => rules.set(rule.id,rule));
        }
    }
};
const ctx = vm.createContext({
    api, async updateProxyRules() { rewrites++; }, URL, Response, AbortController, setTimeout, clearTimeout, crypto:crypto.webcrypto,
    console:{log(){},warn(){},error(){}}, Date:{ now:() => now },
    async fetch(input, options) {
        const {hostname,pathname} = new URL(input);
        const id = hostname.split('.')[0];
        calls.push({id,pathname,auth:options.headers?.['X-Auth-Token']});
        const headers = {'X-RTE-Relay':'eventlab-ddg'};
        if (pathname === '/proxy/status') return new Response(JSON.stringify({
            overload: { inflight: id === 'proxy9' ? 60 : 1, maxInflight:64 }
        }), {headers});
        if (pathname === '/proxy/transfer') return new Response(id === 'proxy8' ? payload.subarray(0,16366) : payload,{headers});
        const channel = pathname.split('/').pop().split('.')[0];
        if (channel === 'offline') return new Response('',{status:404});
        const height = channel === 'alpha' ? (id === 'proxy7' ? 1080 : 720) : (id === 'proxy4' ? 1440 : 720);
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x' + height + ',FRAME-RATE=60\nhttps://media.invalid/', {headers});
    }
});
vm.runInContext(core + '\n' + firefoxListener + `
    let extensionEnabled = true, hideAudioOnlyEnabled = false, proxyProvider = getProxyProvider('auto');
    let currentProxyUrl = PROXY_SERVERS[0], liveProvider = null, lastInterceptTime = 0, interceptCount = 0;
    const russiaOnlyChannelsSet = new Set(['bypass']);
    function isRussiaOnlyUsherUrlFromSet(url) { return russiaOnlyChannelsSet.has(extractTwitchChannelFromUsherUrl(url)); }
    let tabRoutes = createTabRoutes(api, api.declarativeNetRequest);
    this.router = tabRoutes;
    this.listener = createProxyListener('&auth=account-fixture');
    this.test = {channelFromUrl, providerCheckView, bestChannelRoute, healthCache, playlistKey, findAvailableProxy, PROXY_SERVERS};
`, ctx);
const sender = (tabId,channel) => ({ id:'fixture', frameId:0, tab:{id:tabId}, url:'https://www.twitch.tv/'+(channel || 'videos/123') });
const measure = (tab, channel, id, force=false) => ctx.router.handle({type:'measureProvider', id, channel, force}, sender(tab,channel));
const select = (tab, channel) => ctx.router.handle({type:'applyChannelAuto', channel}, sender(tab,channel));
const usher = channel => 'https://usher.ttvnw.net/api/v2/channel/hls/' + channel + '.m3u8?test';
const show = (data,channel) => ctx.test.providerCheckView(data,channel);
const P4 = 'https://proxy4.rte.net.ru/', P7 = 'https://proxy7.rte.net.ru/';
(async()=>{
    for (const channel of ['videos/1234','directory','alice/clip/test','alice/videos','settings','search']) {
        assert.equal(ctx.test.channelFromUrl(sender(1,channel).url),null);
    }
    assert.equal(ctx.test.channelFromUrl(sender(1,'popout/ALPHA').url),'alpha');
    const player = 'https://player.twitch.tv/?parent=twitch.tv&player=popout&';
    assert.equal(ctx.test.channelFromUrl(player + 'channel=Alpha_1&muted=true'), 'alpha_1');
    for (const query of ['video=v123', 'collection=abc', 'channel=', 'channel=bad%2Fname', 'channel=' + 'a'.repeat(26)]) {
        assert.equal(ctx.test.channelFromUrl(player + query), null);
    }
    assert.equal(ctx.test.channelFromUrl('https://www.twitch.tv/alpha?channel=bravo'), 'alpha');
    assert.equal(ctx.test.channelFromUrl('https://id.twitch.tv/?channel=bravo'), null);
    const [a4,b4,a7,b7,repeat] = await Promise.all([
        measure(1,'alpha','proxy4'),measure(2,'bravo','proxy4'),measure(1,'alpha','proxy7'),
        measure(2,'bravo','proxy7'),measure(3,'alpha','proxy4')
    ]);
    assert.equal(calls.filter(r=>r.id==='proxy4').length,4,'status, body and exactly one master per channel');
    assert.equal(a4.quality,'720p60');
    assert.equal(a7.quality,'1080p60');
    assert.equal(b4.quality,'1440p60');
    assert.equal(b7.quality,'720p60');
    assert.equal(repeat.quality,a4.quality);
    assert.equal(show(a4,'bravo').text,'');
    assert.equal(await select(1,'alpha'),P7);
    assert.equal(await select(2,'bravo'),P4);
    assert.equal(rules.size,2);
    for(const [tab,ch,base] of [[1,'alpha',P7],[2,'bravo',P4]]) {
        const rule = rules.get(tab+1);
        assert.equal(rule.condition.tabIds.join(','),String(tab));
        assert(new RegExp(rule.condition.regexFilter).test(usher(ch)));
        assert(!new RegExp(rule.condition.regexFilter).test(usher('unrelated')));
        assert(rule.action.redirect.regexSubstitution.startsWith(base));
        assert(ctx.listener({tabId:tab,url:usher(ch)}).redirectUrl.startsWith(base));
    }
    assert(ctx.listener({tabId:1,url:usher('bravo')}).redirectUrl.startsWith(P4));
    assert.equal(ctx.listener({tabId:1,url:usher('bypass')}).redirectUrl,undefined);
    assert.equal(await measure(1,'bypass','proxy4'),null);
    assert.equal(await ctx.router.handle({type:'applyChannelAuto',channel:'alpha'},sender(2,'bravo')),null);
    assert.equal(await measure(1,'alpha','https://untrusted.invalid/'),null);
    assert.equal(await ctx.test.findAvailableProxy([P4]),P4);
    assert.equal(calls.length,8,'the background and picker share recent load and transfer');
    const fail = await measure(1,'alpha','proxy8');
    assert.equal(fail.stage,'transfer');
    assert.equal(fail.received,16366);
    assert.equal(show(fail,'alpha').status,'bad');
    assert.equal((await measure(1,'alpha','proxy9')).stage,'load');
    assert(!calls.some(r=>['proxy8','proxy9'].includes(r.id)&&r.pathname.includes('m3u8')));
    const offline = await measure(1,'offline','proxy4');
    assert.equal(offline.stage,'channel');
    assert.equal(show(offline,'offline').status,'channel');
    assert.equal(ctx.test.bestChannelRoute('offline',P4),null);
    assert.equal((await measure(1,null,'proxy4')).quality,null);
    await measure(1,'alpha','proxy16');
    assert(!calls.some(r=>r.id==='proxy16' && r.auth));
    const key = ctx.test.playlistKey;
    const alpha4 = ctx.test.healthCache.get(key('proxy4','alpha'));
    const alpha7 = ctx.test.healthCache.get(key('proxy7','alpha'));
    Object.assign(alpha4,{quality:'1080p60',ms:200});
    alpha7.ms=260;
    assert.equal(ctx.test.bestChannelRoute('alpha',P7),P7,'ignore small timing fluctuations');
    alpha7.ms=450;
    assert.equal(ctx.test.bestChannelRoute('alpha',P7),P4,'prefer the faster route at equal quality');
    alpha4.quality='1080p30';
    assert.equal(ctx.test.bestChannelRoute('alpha',P4),P7,'fps matters before latency');
    vm.runInContext('tabRoutes = createTabRoutes(api, api.declarativeNetRequest);this.router=tabRoutes;',ctx);
    await new Promise(setImmediate);
    assert.equal(ctx.router.lookup(2,'bravo'),P4,'restores session rules on service worker wakeup');
    navigate({tabId:1,frameId:0,url:sender(1,'bravo').url});
    await new Promise(setImmediate);
    assert.equal(rules.size,1);
    assert.equal(ctx.router.lookup(1,'alpha'),null);
    assert.equal(ctx.router.lookup(2,'bravo'),P4);
    closeTab(2);
    await new Promise(setImmediate);
    assert.equal(rules.size,0);
    now+=16000;
    let start=calls.length;
    await measure(1,'alpha','proxy4');
    assert.deepEqual(calls.slice(start).map(r=>r.pathname),['/proxy/status']);
    assert.equal(await select(1, 'alpha'), P7, 'a late slower result cannot win just because the better load sample expired');
    assert.equal(calls.at(-1).id, 'proxy7');
    assert.equal(calls.at(-1).pathname, '/proxy/status');
    closeTab(1);
    await new Promise(setImmediate);
    now+=300001;
    start=calls.length;
    await measure(1,'alpha','proxy4');
    assert.equal(calls.length-start,2,'playlist expired but transfer is still valid');
    start=calls.length;
    await measure(1,'alpha','proxy4',true);
    await measure(1,'alpha','proxy4',true);
    assert.equal(calls.length-start,3,'watchdog forces one recheck of all stages');
    for (let click = 0; click < 2; click++) {
        start = calls.length;
        await measure(1, 'alpha', 'proxy4', 'manual');
        assert.deepEqual(calls.slice(start).map(c => c.pathname), [
            '/proxy/status', '/proxy/transfer', '/https://usher.ttvnw.net/api/channel/hls/alpha.m3u8'
        ], 'each explicit click ignores cached checks and the watchdog cooldown');
    }
    start = calls.length;
    await measure(1, 'alpha', 'luminous-eu', 'manual');
    await measure(1, 'alpha', 'luminous-eu', 'manual');
    assert.equal(calls.length-start, 2, 'third-party playlist TTL is bypassed too');
    assert(calls.slice(start).every(c => !c.auth));
    start = calls.length;
    await Promise.all([measure(1, 'offline', 'proxy4', 'manual'), measure(2, 'offline', 'proxy4', 'manual')]);
    assert.equal(calls.length-start, 4, 'concurrent manual checks share all stages including the control playlist');
    assert.equal((await measure(1, 'offline', 'proxy4')).stage, 'channel');
    await select(1, 'alpha');
    assert.equal(rules.size,1);
    await accountChanged({cookie:{name:'unrelated',domain:'.twitch.tv'}});
    assert.equal(rewrites,0);
    await accountChanged({cookie:{name:'auth-token',domain:'.twitch.tv'}});
    assert.equal(rewrites,1);
    assert.equal(rules.size,0,'logged-out users cannot inherit a tab redirect with the old token');
    assert.equal(ctx.test.healthCache.has(key('proxy4','alpha')),false);
    vm.runInContext("proxyProvider = getProxyProvider('proxy5')",ctx);
    assert.equal(await select(1,'alpha'),null,'manual selection cannot be replaced');
    console.log('channel-health-selfcheck: OK');
})().catch(err=>{console.error(err);process.exitCode=1;});
