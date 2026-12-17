#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let now = 10000000;
let roll = 0, draws = 0;
const calls = [];
const runtime = vm.createContext({
    AbortController, setTimeout, clearTimeout, Date: { now: () => now },
    Math: Object.assign(Object.create(Math), { random: () => { draws++; return roll; } }),
    fetch: async (url, opts) => {
        calls.push(url);
        assert.equal(opts.credentials, 'omit');
        assert.equal(opts.redirect, 'error');
        if (url.includes('proxy6')) throw Error('unreachable');
        return {ok: true, json: async () => input};
    }
});
const source = fs.readFileSync(path.join(__dirname, '../src/core/support.js'), 'utf8');
vm.runInContext(source + '\nthis.test = { openBoostyGoal, loadBoostyGoal, choosePromotion, supportLinks }', runtime);
const { openBoostyGoal, loadBoostyGoal, choosePromotion, supportLinks } = runtime.test;
const node = () => ({
    children: new Map(),
    dataset: {},
    appendChild(child) { child.parentElement = this; },
    querySelector(key) {
        if (!this.children.has(key)) this.children.set(key, node());
        return this.children.get(key);
    }
});
let input = {data:[
    {priority:99, targetSum: 900, finishTime: 123},
    {priority:5, createdAt:50, targetSum:0},
    {priority:4, createdAt:10, targetSum:100, description:'older'},
    {priority:4, createdAt:15, targetSum:296, currentSum:240, finishTime:null,
        currencyCurrentSums:{RUB:27500}, currencyTargetSums:{RUB:25000},
        description:'<b>test</b>\nthank you'},
    {priority:3, createdAt:20, targetSum:100, description:'lower priority'}
]};
(async () => {
    const picked = openBoostyGoal(input);
    assert.equal(picked.title, '<b>test</b>');
    assert.equal(picked.current, 27500);
    assert.equal(picked.target, 25000);
    assert.equal(openBoostyGoal({data:[{targetSum:1, finishTime:0}]}),null);
    assert.throws(() => openBoostyGoal({error:true}));
    const links = supportLinks();
    assert.match(links, /class="reyohoho-tribute-label"><svg class="reyohoho-heart-icon"[^>]*aria-hidden="true"[\s\S]*?<\/svg>Tribute<\/span>/);
    assert.match(links, /role="group" aria-label="Tribute">[\s\S]*>Tribute<\/span>[\s\S]*>Сайт<\/span>[\s\S]*>ТГ<\/span>/);
    assert.match(fs.readFileSync(path.join(__dirname, '../src/core/ui-panel.js'), 'utf8'),
        /class="reyohoho-tg-link"[^>]*>\s*<svg class="reyohoho-tg-icon"/);
    for (const href of ['https://boosty.to/sentryward/purchase/3653268?ssource=DIRECT&share=subscription_link',
        'https://web.tribute.tg/s/1fZY','https://t.me/tribute/app?startapp=s1fZY']) {
        assert(links.includes('href="' + href + '"'));
    }
    const panel = node(), goal = panel.querySelector('.reyohoho-goal');
    const sponsor = panel.querySelector('.reyohoho-sponsor');
    const fallback = panel.querySelector('.reyohoho-support-card');
    const support = panel.querySelector('.reyohoho-promo-support');
    const linksNode = panel.querySelector('.reyohoho-links');
    const first = choosePromotion(panel,true);
    assert.equal(sponsor.hidden,false);
    assert.equal(support.hidden,true);
    assert.equal(draws,0,'no lottery until an active goal is known');
    await Promise.all([first,choosePromotion(panel,false),loadBoostyGoal()]);
    assert.equal(draws,0,'a late response cannot redraw an earlier opening');
    assert.equal(sponsor.hidden,true);
    assert.equal(goal.hidden,false);
    assert.equal(fallback.hidden,true);
    assert.equal(panel.querySelector('.reyohoho-links').parentElement,panel);
    assert.equal(goal.querySelector('progress').value,100);
    assert.equal(goal.querySelector('.reyohoho-goal-percent').textContent,'110%');
    assert.equal(goal.querySelector('.reyohoho-goal-name').textContent,'<b>test</b>');
    assert.equal(calls.length,2,'one failed origin then one backup for concurrent callers');
    choosePromotion(panel,true);
    assert.equal(sponsor.hidden,false,'active goal can alternate with sponsor');
    assert.equal(support.hidden,true);
    assert.equal(draws,1);
    input = {data:[]};
    roll = 0.5;
    now+=899999;
    choosePromotion(panel,true);
    assert.equal(goal.hidden,false);
    assert.equal(calls.length,2);
    now++;
    const refresh = choosePromotion(panel,true);
    assert.equal(sponsor.hidden,false,'expired goal is not shown while refreshing');
    await refresh;
    assert.equal(support.hidden,true);
    assert.equal(sponsor.hidden,false);
    assert.equal(linksNode.parentElement,panel);
    assert.equal(calls.length,4);
    for (roll of [0,0.49,0.5,0.99]) {
        await choosePromotion(panel,true);
        assert.equal(sponsor.hidden,false);
        assert.equal(support.hidden,true);
        assert.equal(linksNode.parentElement,panel);
    }
    assert.equal(draws,2,'only active goals with advertising enabled need a draw');
    await choosePromotion(panel,false);
    assert.equal(sponsor.hidden,true);
    assert.equal(fallback.hidden,false);
    assert.equal(linksNode.parentElement,fallback);
    assert.equal(calls.length,4,'empty results also have a TTL');
    for (input of [{data:[{targetSum:200,finishTime:123}]},{error:true}]) {
        now+=900000;
        await choosePromotion(panel,true);
        assert.equal(sponsor.hidden,false,'closed or unavailable goal keeps Tubernet');
        assert.equal(support.hidden,true);
        assert.equal(linksNode.parentElement,panel);
    }
    now+=60000;
    input = {data:[{targetSum:100,currentSum:10,finishTime:null}]};
    await choosePromotion(panel,true);
    assert.equal(sponsor.hidden,true,'new goals return to the rotation');
    assert.equal(goal.hidden,false);
    assert.equal(draws,3);
    console.log('support-selfcheck: OK');
})().catch(err=>{console.error(err); process.exitCode=1;});
