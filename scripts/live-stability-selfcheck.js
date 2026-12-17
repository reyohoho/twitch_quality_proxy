#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const SOURCE = fs.readFileSync(path.join(__dirname, '../src/core/live-stability.js'), 'utf8');
const PLAYLIST = 'https://video-weaver.arn03.hls.ttvnw.net/v1/playlist/live.m3u8';
const SEGMENT = 'https://video-weaver.arn03.hls.ttvnw.net/v1/playlist/seg.ts?sig=keep';
const HEAD = '#EXTM3U\n#EXT-X-TWITCH-LIVE-SEQUENCE:100\n#EXT-X-MEDIA-SEQUENCE:10\n';
const LIVE = HEAD + '#EXTINF:2.000,live\nseg.ts?sig=keep\n#EXT-X-TWITCH-PREFETCH:next.ts\n#EXT-X-TWITCH-PREFETCH-DISCONTINUITY\n';
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };

function setup(handler, playlistText = LIVE, recovery = {}) {
    let now = 0, next = 0;
    const timers = new Map(), calls = [];
    const context = vm.createContext({
        module: { exports: {} }, Request, Response, Headers, URL, TextDecoder, ReadableStream,
        AbortController, AbortSignal, DOMException,
        Date: class extends Date { static now() { return now; } },
        setTimeout(fn, delay) { const id = ++next; timers.set(id, { fn, at: now + delay }); return id; },
        clearTimeout(id) { timers.delete(id); }
    });
    vm.runInContext(SOURCE, context);
    const fetch = context.module.exports.createStableLiveFetch((input, init) => {
        const request = new Request(input, init);
        calls.push(request);
        if (request.url === PLAYLIST && playlistText !== null) {
            const response = new Response(playlistText);
            Object.defineProperty(response, 'url', { value: PLAYLIST });
            return Promise.resolve(response);
        }
        return handler(request, calls.filter(r => r.url === request.url).length);
    }, recovery);
    return {
        fetch, calls, timers,
        async seed() { await (await fetch(PLAYLIST)).text(); calls.length = 0; },
        async advance(ms) {
            await tick();
            const end = now + ms;
            while (true) {
                const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
                if (!entry || entry[1].at > end) break;
                now = entry[1].at;
                timers.delete(entry[0]);
                entry[1].fn();
                await tick();
            }
            now = end;
            await tick();
        }
    };
}
function stalled(request, initial = [1, 2]) {
    return new Response(new ReadableStream({
        start(controller) {
            if (initial.length) controller.enqueue(Uint8Array.from(initial));
            request.signal.addEventListener('abort', () => {
                try { controller.error(request.signal.reason); } catch (_) {}
            }, { once: true });
        }
    }));
}
async function playlistCase(text, url = PLAYLIST) {
    const context = vm.createContext({ module: { exports: {} }, Request, Response, Headers, URL, TextDecoder, ReadableStream, AbortController, AbortSignal, DOMException, Date, setTimeout, clearTimeout });
    vm.runInContext(SOURCE, context);
    const response = new Response(text, { headers: { 'Content-Length': String(Buffer.byteLength(text)), 'Content-Type': 'application/vnd.apple.mpegurl' } });
    Object.defineProperty(response, 'url', { value: url });
    const fetch = context.module.exports.createStableLiveFetch(async () => response);
    return { response, result: await fetch(url), fetch };
}

let stage = 'playlist cases';
const watchdog = setTimeout(() => { console.error('Unfinished selfcheck: ' + stage); process.exit(1); }, 10000);
(async () => {
    {
        const { response, result } = await playlistCase(LIVE);
        assert.notStrictEqual(result, response);
        assert.strictEqual(result.url, PLAYLIST);
        assert.strictEqual(result.headers.get('content-length'), null);
        assert.strictEqual(await result.clone().text(), HEAD + '#EXTINF:2.000,live\nseg.ts?sig=keep\n');
        assert.strictEqual(result.clone().url, PLAYLIST, 'metadata survives clone');
        await result.text();
        assert.throws(() => result.clone(), TypeError, 'used body cannot be cloned');
    }
    for (const text of [LIVE + '#EXT-X-ENDLIST\n', LIVE.replace(HEAD, '#EXTM3U\n'), LIVE + '#EXT-X-PART:DURATION=0.3,URI="part.ts"\n', LIVE + '#EXT-X-BYTERANGE:100\n', LIVE + '#EXT-X-PLAYLIST-TYPE:EVENT\n']) {
        const { response, result } = await playlistCase(text);
        assert.strictEqual(result, response, 'unsupported/VOD playlist is untouched');
        await result.text();
    }
    {
        stage = 'normal segment';
        const response = new Response('normal');
        const t = setup(async () => response);
        await t.seed();
        assert.strictEqual(await t.fetch(SEGMENT), response, 'winner is the untouched original Response');
        assert.strictEqual(await response.text(), 'normal');
        assert.strictEqual(t.calls.length, 1);
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'midstream hedge';
        let winner;
        const t = setup(async (r, n) => n === 1 ? stalled(r) : (winner = new Response('hedge')));
        await t.seed();
        const pending = t.fetch(new Request(SEGMENT, { credentials: 'include', headers: { 'X-Test': 'kept' } }));
        await t.advance(1000);
        const result = await pending;
        assert.strictEqual(result, winner);
        assert.strictEqual(await result.text(), 'hedge', 'no primary bytes spliced into hedge');
        assert.strictEqual(t.calls.length, 2);
        assert.strictEqual(t.calls[0].signal.aborted, true);
        assert.strictEqual(t.calls[1].cache, 'no-store');
        assert.strictEqual(t.calls[1].credentials, 'include');
        assert.strictEqual(t.calls[1].headers.get('X-Test'), 'kept');
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'TTFB hedge';
        const t = setup((r, n) => n === 1 ? new Promise((_, reject) => r.signal.addEventListener('abort', () => reject(r.signal.reason))) : Promise.resolve(new Response('TTFB hedge')));
        await t.seed();
        const pending = t.fetch(SEGMENT);
        await t.advance(1000);
        assert.strictEqual(await (await pending).text(), 'TTFB hedge');
        assert.strictEqual(t.calls.length, 2);
        assert.strictEqual(t.timers.size, 0);
    }
    for (const failHedge of [
        () => new Response('gone', { status: 404 }),
        () => Promise.reject(new TypeError('network')),
        () => new Response(null),
        () => new Response('unsupported', { headers: { 'Content-Encoding': 'gzip' } }),
        () => new Response('oversized', { headers: { 'Content-Length': String(17 * 1024 * 1024) } })
    ]) {
        stage = 'failed hedge';
        let resume;
        const primary = new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); resume = () => { c.enqueue(new Uint8Array([2])); c.close(); }; } }));
        const t = setup(async (r, n) => n === 1 ? primary : failHedge());
        await t.seed();
        const pending = t.fetch(SEGMENT);
        await t.advance(1000);
        assert.strictEqual(t.calls[0].signal.aborted, false, 'failed hedge must not cancel primary');
        resume();
        assert.strictEqual(await pending, primary);
        assert.deepStrictEqual([...new Uint8Array(await primary.arrayBuffer())], [1, 2]);
        assert.strictEqual(t.timers.size, 0);
    }
    {
        const t = setup(async r => stalled(r));
        await t.seed();
        stage = 'external abort';
        const controller = new AbortController();
        const pending = t.fetch(SEGMENT, { signal: controller.signal });
        const rejection = assert.rejects(pending, e => e.name === 'AbortError');
        await t.advance(1000);
        controller.abort();
        await rejection;
        assert.strictEqual(t.calls.length, 2);
        assert(t.calls.every(r => r.signal.aborted));
        assert.strictEqual(t.timers.size, 0);
    }
    {
        const t = setup(async r => stalled(r));
        await t.seed();
        stage = 'deadline';
        const pending = t.fetch(SEGMENT);
        const rejection = assert.rejects(pending, e => e.name === 'TimeoutError');
        await t.advance(8000);
        await rejection;
        assert.strictEqual(t.calls.length, 2, 'never more than one hedge');
        assert(t.calls.every(r => r.signal.aborted));
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'POST Request body remains usable by native fetch';
        const t = setup(async () => new Response('pass'));
        const request = new Request('https://gql.twitch.tv/gql', { method: 'POST', body: '{"query":"keep"}' });
        await (await t.fetch(request)).text();
        assert.strictEqual(await t.calls[0].text(), '{"query":"keep"}');
        assert.strictEqual(t.timers.size, 0);
    }
    {
        const t = setup(() => { throw new TypeError('native failure'); });
        assert.throws(() => t.fetch('https://gql.twitch.tv/gql', { method: 'POST' }), /native failure/);
        assert.strictEqual(t.calls.length, 1, 'pass-through must not retry synchronous errors');
    }
    {
        const t = setup(async () => Promise.reject(undefined));
        await t.seed();
        await assert.rejects(t.fetch(SEGMENT));
        assert.strictEqual(t.timers.size, 0, 'even a non-Error rejection releases the resource');
    }
    for (const init of [{ method: 'POST' }, { headers: { Range: 'bytes=0-1' } }]) {
        const response = new Response('pass');
        const t = setup(async () => response);
        await t.seed();
        assert.strictEqual(await t.fetch(SEGMENT, init), response);
        assert.strictEqual(t.timers.size, 0);
        await response.text();
    }
    for (const init of [{ status: 404 }, { status: 206, headers: { 'Content-Range': 'bytes 0-1/2' } }, { headers: { 'Content-Length': String(17 * 1024 * 1024) } }, { headers: { 'Content-Encoding': 'gzip' } }]) {
        const response = new Response('pass', init);
        const t = setup(async () => response);
        await t.seed();
        assert.strictEqual(await t.fetch(SEGMENT), response);
        assert.strictEqual(t.calls.length, 1);
        assert.strictEqual(t.timers.size, 0);
        await response.text();
    }
    {
        stage = 'size cap';
        let close;
        const controller = new AbortController();
        const response = new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(16 * 1024 * 1024)); close = () => c.close(); } }));
        const t = setup(async () => response);
        await t.seed();
        assert.strictEqual(await t.fetch(SEGMENT, { signal: controller.signal }), response, 'size cap returns original streaming body');
        assert.strictEqual(t.timers.size, 0);
        assert.strictEqual(t.calls[0].signal.aborted, false);
        controller.abort();
        assert.strictEqual(t.calls[0].signal.aborted, true, 'caller signal remains linked after pass-through');
        close();
        assert.strictEqual((await response.arrayBuffer()).byteLength, 16 * 1024 * 1024);
    }
    {
        const t = setup(async () => new Response('untracked'));
        await t.seed();
        await t.advance(60001);
        assert.strictEqual(await (await t.fetch(SEGMENT)).text(), 'untracked');
        assert.strictEqual(t.timers.size, 0, 'expired URI is no longer buffered');
    }
    {
        stage = 'concurrency';
        const t = setup(async r => stalled(r));
        await t.seed();
        const abort = new AbortController();
        const a = t.fetch(SEGMENT, { signal: abort.signal });
        const b = t.fetch(SEGMENT, { signal: abort.signal });
        const rejected = Promise.all([assert.rejects(a), assert.rejects(b)]);
        await tick();
        const c = await t.fetch(SEGMENT, { signal: abort.signal });
        assert(c instanceof Response, 'third concurrent resource passes through');
        await t.advance(1000);
        assert.strictEqual(t.calls.length, 4, 'only one global hedge for two monitored resources');
        abort.abort();
        await rejected;
        await c.body.cancel().catch(() => {});
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'progress resets idle timer';
        let stream;
        const response = new Response(new ReadableStream({ start(c) { stream = c; } }));
        const t = setup(async () => response);
        await t.seed();
        const pending = t.fetch(SEGMENT);
        await t.advance(900);
        stream.enqueue(new Uint8Array([1]));
        await t.advance(900);
        stream.enqueue(new Uint8Array([2]));
        stream.close();
        assert.strictEqual(await pending, response);
        assert.strictEqual(t.calls.length, 1, 'progress prevents unnecessary hedges');
        await response.arrayBuffer();
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'primary wins after hedge started';
        let stream;
        const primary = new Response(new ReadableStream({ start(c) { stream = c; c.enqueue(new Uint8Array([1])); } }));
        const t = setup(async (r, n) => n === 1 ? primary : stalled(r));
        await t.seed();
        const pending = t.fetch(SEGMENT);
        await t.advance(1000);
        stream.close();
        assert.strictEqual(await pending, primary);
        assert.strictEqual(t.calls[1].signal.aborted, true);
        assert.strictEqual(t.calls[0].signal.aborted, false);
        await primary.arrayBuffer();
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'a master fetched during recovery registers markerless variants';
        const master = 'https://usher.ttvnw.net/api/v2/channel/hls/channel.m3u8';
        const variant = 'https://video-weaver.test.ttvnw.net/variant.m3u8';
        const t = setup(async r => new Response(r.url === master
            ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n' + variant + '\n'
            : '#EXTM3U\n#EXTINF:2,live\nseg.ts\n#EXT-X-TWITCH-PREFETCH:next.ts\n'), null, { until: 45000 });
        await (await t.fetch(master)).text();
        await t.advance(44999);
        assert((await (await t.fetch(variant)).text()).includes('PREFETCH'));
        await t.advance(1);
        assert(!(await (await t.fetch(variant)).text()).includes('PREFETCH'));
        const segment = t.fetch('https://video-weaver.test.ttvnw.net/seg.ts');
        assert(t.timers.size > 0, 'monitor the next segment without another master');
        await (await segment).text();
        await t.advance(16000);
        assert(!(await (await t.fetch(variant)).text()).includes('PREFETCH'), 'active variant survives master expiry');
        await t.advance(60001);
        assert((await (await t.fetch(variant)).text()).includes('PREFETCH'), 'inactive variant still expires');
    }
    {
        stage = 'master registers live variant without proprietary markers';
        const masterUrl = 'https://usher.ttvnw.net/api/channel/hls/channel.m3u8?sig=keep';
        const variantUrl = 'https://video-weaver.arn03.hls.ttvnw.net/variant.m3u8';
        const t = setup(async r => new Response(r.url === masterUrl
            ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n' + variantUrl + '\n'
            : '#EXTM3U\n#EXTINF:2.000,live\nseg.ts\n#EXT-X-TWITCH-PREFETCH:next.ts\n'));
        await (await t.fetch(masterUrl)).text();
        const variant = await t.fetch(variantUrl);
        assert(!(await variant.text()).includes('PREFETCH'));
        const pending = t.fetch('https://video-weaver.arn03.hls.ttvnw.net/seg.ts');
        assert(t.timers.size > 0, 'relative URI from known variant is monitored');
        await (await pending).text();
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'bounded registry';
        const entries = Array.from({ length: 257 }, (_, i) => '#EXTINF:2.000,live\nhttps://video-weaver.arn03.hls.ttvnw.net/' + i + '.ts\n').join('');
        const t = setup(async () => new Response('pass'), HEAD + entries);
        await t.seed();
        const old = t.fetch('https://video-weaver.arn03.hls.ttvnw.net/0.ts');
        assert.strictEqual(t.timers.size, 0, 'oldest URI evicted at 256 entries');
        await (await old).text();
        const recent = t.fetch('https://video-weaver.arn03.hls.ttvnw.net/256.ts');
        assert(t.timers.size > 0);
        await (await recent).text();
        assert.strictEqual(t.timers.size, 0);
    }
    {
        stage = 'keys and init maps pass through';
        const t = setup(async () => new Response('pass'), LIVE + '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-MAP:URI="init.mp4"\n');
        await t.seed();
        for (const uri of ['key', 'init.mp4', 'other.ts']) {
            const pending = t.fetch(new URL(uri, PLAYLIST).href);
            assert.strictEqual(t.timers.size, 0);
            await (await pending).text();
        }
    }
    {
        stage = 'stalled playlist body returns to native handling';
        let response;
        const t = setup(async r => (response = stalled(r)), null);
        let result;
        const pending = t.fetch(PLAYLIST).then(value => { result = value; return value; });
        await t.advance(1000);
        assert.strictEqual(result, response, 'playlist monitor cannot hide headers forever');
        assert.strictEqual(await pending, response);
        assert.strictEqual(t.calls[0].signal.aborted, false, 'only the monitor is cancelled, not native playback');
        assert.strictEqual(t.timers.size, 0);
        await response.body.cancel();
    }
    console.log('live-stability-selfcheck: ok');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(watchdog));
