'use strict';
/**
 * An Expert's price on the person's own choices (plan 254): signed in, the models their own keys reach and the models
 * on their online computers, from OpenVibe.AI's GET /api/v1/choices read with their own session token, go into
 * openvibe-sdk/agents/blueprint's estimate() beside Exchange's catalog. Off by default; signed out, or with AI failing or
 * slow, the page shows Exchange's price alone.
 *   node test/expert-own-price.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const configLib = require('../server/config');
const { createExpertPrices, ownChoicesOf, ownOf, choicesOf, OWN_TTL_MS } = require('../server/agents/expert-price');

const ID = 'bp_stream_producer';
const EXCHANGE = 'https://api.exchange.test';
const AI = 'https://ai.test';
const offer = (inUsd, outUsd) => ({ status: 'up', price: { in: inUsd, out: outUsd, per: '1M tokens', currency: 'USD' } });
const CATALOG = {
    models: [
        { slug: 'acme/cheap', name: 'Cheap One', family: 'Acme', kind: 'chat', context: 128000, capabilities: { tools: true }, offers: [offer(1, 2)] },
        { slug: 'acme/eyes', name: 'Eyes', family: 'Acme', kind: 'chat', context: 128000, capabilities: { tools: true, vision: true }, offers: [offer(3, 6)] },
    ],
};
const keyRow = (model, o = {}) => ({ model, source: 'keys', name: model, maker: 'acme', price_estimate_usd: 0, adult: false, ...o });
const machineRow = (model, name = 'Desk PC') => ({ model, source: 'machines', machine: 'mach_1', machine_name: name, name: model, price_estimate_usd: 0, adult: false });
const answerOf = ({ keys = [], machines = [] } = {}) => ({ task: { name: 'chat.reply' }, options: { openvibe: [], keys, machines } });

/** A stand-in Exchange and OpenVibe.AI: AI answers each person (by their bearer token) with their own options. */
function upstreams(byToken = {}) {
    const seen = [];
    let mode = 'ok';
    const fetchImpl = async (url, o = {}) => {
        const u = String(url);
        const h = o.headers || {};
        const auth = typeof h.get === 'function' ? h.get('authorization') : (h.Authorization || h.authorization || null);
        seen.push({ url: u, auth });
        const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (u.startsWith(EXCHANGE)) return json(200, CATALOG);
        if (mode === 'fail') return json(503, { code: 'down' });
        if (mode === 'hang') return new Promise((_, reject) => { o.signal && o.signal.addEventListener('abort', () => reject(o.signal.reason || new Error('aborted'))); });
        const token = String(auth || '').replace(/^Bearer /, '');
        return byToken[token] ? json(200, byToken[token]) : json(401, { code: 'token.invalid' });
    };
    return { seen, fetchImpl, mode: (m) => { mode = m; }, ai: () => seen.filter((x) => x.url.startsWith(AI)) };
}

const cfg = (over = {}) => ({ ai: { exchangeUrl: EXCHANGE, url: AI, expertOwnPrices: true, ...over } });
const ada = { subject: 'usr_01HZY0000000000000000000AA', token: 'ada-token' };
const bo = { subject: 'usr_01HZY0000000000000000000BB', token: 'bo-token' };

(async () => {
    const stock = require('../experts/stream-producer.json');       // uses tools
    const plain = require('../experts/purchase-researcher.json');   // uses none
    const list = choicesOf(CATALOG);

    await check('AI\'s options as the Dispatcher\'s: a key\'s model with Exchange\'s capabilities, a computer\'s model with none', async () => {
        const own = ownChoicesOf(answerOf({
            keys: [keyRow('acme/cheap'), keyRow('acme/unknown'), keyRow('acme/eyes', { adult: true }), keyRow('acme/eyes', { source: 'openvibe' })],
            machines: [machineRow('llama3.1:8b')],
        }), list);
        assert.deepStrictEqual(own.map((c) => [c.id, c.rung, c.caps, c.price]), [
            ['acme/cheap', 'key', ['tools'], { in: 0, out: 0 }],
            ['llama3.1-8b', 'machine', [], { in: 0, out: 0 }]]);
        assert.strictEqual(own[1].machine, 'Desk PC');
        assert.deepStrictEqual(ownChoicesOf(null, list), []);
        assert.deepStrictEqual(ownChoicesOf({ options: { keys: 'x', machines: null } }, list), []);
    });

    await check('estimate() on their choices: a computer for plain text, a key for tools, nothing a version may not use', async () => {
        const keyed = ownChoicesOf(answerOf({ keys: [keyRow('acme/cheap')] }), list);
        const machined = ownChoicesOf(answerOf({ machines: [machineRow('llama3.1:8b')] }), list);
        assert.deepStrictEqual(ownOf(stock, list, keyed), { rung: 'key', model: 'Cheap One' });
        assert.strictEqual(ownOf(stock, list, machined), null, 'a computer\'s model is not taken to use tools');
        assert.deepStrictEqual(ownOf(plain, list, machined), { rung: 'machine', model: 'llama3.1:8b', machine: 'Desk PC' });
        assert.deepStrictEqual(ownOf(plain, list, [...keyed, ...machined]), { rung: 'machine', model: 'llama3.1:8b', machine: 'Desk PC' }, 'the computer before the key');
        const creditsOnly = { ...stock, brain: { ...stock.brain, rungs: ['allowance', 'credits'] } };
        assert.strictEqual(ownOf(creditsOnly, list, keyed), null, 'a version that may not use their key');
        const seeing = { ...stock, brain: { ...stock.brain, caps: ['vision'] } };
        assert.strictEqual(ownOf(seeing, list, keyed), null, 'their key reaches no model that sees pictures');
        const pinned = { ...stock, brain: { ...stock.brain, pick: 'exact', model: 'acme/eyes' } };
        assert.strictEqual(ownOf(pinned, list, keyed), null, 'pinned to another model than their key reaches');
        assert.strictEqual(ownOf(stock, list, []), null);
    });

    await check('off by default; off, or signed out, AI is never asked', async () => {
        assert.strictEqual(configLib.load({ NODE_ENV: 'test' }).ai.expertOwnPrices, false);
        assert.strictEqual(configLib.load({ NODE_ENV: 'test', ACTOR_EXPERT_OWN_PRICES: '1' }).ai.expertOwnPrices, true);
        const x = upstreams({ 'ada-token': answerOf({ keys: [keyRow('acme/cheap')] }) });
        const off = createExpertPrices({ config: cfg({ expertOwnPrices: false }), getKey: async () => 'svc', fetchImpl: x.fetchImpl });
        assert.deepStrictEqual(await off.perRun(stock, { person: ada }), { usd: 0.0144, model: 'Cheap One', turns: 4, free: false });
        const on = createExpertPrices({ config: cfg(), getKey: async () => 'svc', fetchImpl: x.fetchImpl });
        assert.strictEqual((await on.perRun(stock, { person: null })).own, undefined);
        assert.strictEqual((await on.perRun(stock, { person: { subject: 'service:actor', token: 'ada-token' } })).own, undefined, 'not a person');
        assert.strictEqual((await on.perRun(stock, { person: { subject: ada.subject, token: null } })).own, undefined, 'no token');
        assert.strictEqual(x.ai().length, 0);
    });

    await check('each person with their own token, once for two at once, kept 30 s; another person never sees theirs', async () => {
        const x = upstreams({ 'ada-token': answerOf({ keys: [keyRow('acme/cheap')] }), 'bo-token': answerOf() });
        let at = 0;
        const prices = createExpertPrices({ config: cfg(), getKey: async () => 'svc', fetchImpl: x.fetchImpl, now: () => at });
        const [a, b] = await Promise.all([prices.perRun(stock, { person: ada }), prices.perRun(stock, { person: ada })]);
        assert.deepStrictEqual([a.own, b.own], [{ rung: 'key', model: 'Cheap One' }, { rung: 'key', model: 'Cheap One' }]);
        assert.strictEqual(a.usd, 0.0144, 'Exchange\'s price stays beside it');
        assert.deepStrictEqual(x.ai(), [{ url: `${AI}/api/v1/choices?task=chat.reply`, auth: 'Bearer ada-token' }], 'one read, as Ada, at AI only');
        assert.strictEqual((await prices.perRun(stock, { person: bo })).own, undefined, 'Bo has no key: Exchange\'s price alone');
        assert.deepStrictEqual(x.ai().map((q) => q.auth), ['Bearer ada-token', 'Bearer bo-token']);
        at = OWN_TTL_MS - 1;
        await prices.perRun(stock, { person: ada });
        assert.strictEqual(x.ai().length, 2, 'kept within 30 s');
        at = OWN_TTL_MS + 1;
        await prices.perRun(stock, { person: ada });
        assert.strictEqual(x.ai().length, 3, 'read again after 30 s, so a removed key stops counting');
    });

    await check('AI failing or hanging: Exchange\'s price alone, the page waits at most 1.5 s', async () => {
        const x = upstreams({ 'ada-token': answerOf({ keys: [keyRow('acme/cheap')] }) });
        x.mode('fail');
        let at = 0;
        const prices = createExpertPrices({ config: cfg(), getKey: async () => 'svc', fetchImpl: x.fetchImpl, now: () => at });
        assert.deepStrictEqual(await prices.perRun(stock, { person: ada }), { usd: 0.0144, model: 'Cheap One', turns: 4, free: false });
        x.mode('ok');
        assert.strictEqual((await prices.perRun(stock, { person: ada })).own, undefined, 'a failure is kept as none for 30 s, never retried at every page');
        assert.strictEqual(x.ai().length, 1);
        at = OWN_TTL_MS + 1;
        assert.deepStrictEqual((await prices.perRun(stock, { person: ada })).own, { rung: 'key', model: 'Cheap One' }, 'AI back: their price is back');
        const h = upstreams({});
        h.mode('hang');
        const slow = createExpertPrices({ config: cfg(), getKey: async () => 'svc', fetchImpl: h.fetchImpl });
        const t0 = Date.now();
        const p = await slow.perRun(stock, { person: ada });
        assert.ok(Date.now() - t0 < 3000, `waited ${Date.now() - t0} ms`);
        assert.deepStrictEqual(p, { usd: 0.0144, model: 'Cheap One', turns: 4, free: false });
    });

    await check('main\'s options (#970) carry the person: perRun(doc, { fresh, person }) prices their own choice too', async () => {
        const x = upstreams({ 'ada-token': answerOf({ keys: [keyRow('acme/cheap')] }) });
        const prices = createExpertPrices({ config: cfg(), getKey: async () => 'svc', fetchImpl: x.fetchImpl });
        assert.deepStrictEqual(await prices.perRun(stock, { person: ada }), { usd: 0.0144, model: 'Cheap One', turns: 4, free: false, own: { rung: 'key', model: 'Cheap One' } });
        assert.deepStrictEqual((await prices.perRun(stock, { fresh: true, person: ada })).own, { rung: 'key', model: 'Cheap One' });
        assert.strictEqual((await prices.perRun(stock, { fresh: true })).own, undefined, 'the install screen\'s read names no one');
        assert.strictEqual(x.ai().length, 1, 'one read for Ada, none for a read that names no one');
    });

    const t = await boot();
    try {
        const person = t.network.addUser('ada');
        const other = t.network.addUser('bo');
        const tokens = {};
        const get = (p, as) => t.get(p, as ? { cookie: (tokens[as.username] = tokens[as.username] || t.signIn(as)) } : {});
        const x = upstreams();
        const answers = { ada: answerOf({ keys: [keyRow('acme/cheap')] }), bo: answerOf() };
        const fetchImpl = async (url, o = {}) => {
            const h = o.headers || {};
            const auth = String((typeof h.get === 'function' ? h.get('authorization') : (h.Authorization || h.authorization)) || '');
            if (String(url).startsWith(AI)) {
                const who = Object.entries(tokens).find(([, c]) => auth === `Bearer ${c.replace(/^actor_at=/, '')}`);
                x.seen.push({ url: String(url), auth: who ? who[0] : 'unknown' });
                return new Response(JSON.stringify(who ? answers[who[0]] : {}), { status: who ? 200 : 401, headers: { 'content-type': 'application/json' } });
            }
            return x.fetchImpl(url, o);
        };
        t.ctx.expertPrices = createExpertPrices({ config: { ...t.config, ai: { ...t.config.ai, exchangeUrl: EXCHANGE, url: AI, expertOwnPrices: true } }, getKey: async () => 'svc', fetchImpl });

        await check('signed in with a key: what it costs them on it, and Exchange\'s price beside it; a private page', async () => {
            const r = await get(`/experts/${ID}`, person);
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<b>With your own key, version 1 costs you no Vibes<\/b><small>4 model calls on Cheap One, which your provider bills to your key\. On OpenVibe\.Exchange credits it is about \$0\.015 a run\.<\/small>/);
            assert.match(String(r.headers.get('cache-control')), /private/);
            assert.deepStrictEqual(x.ai().map((q) => q.auth), ['ada'], 'AI asked as Ada, with her own session token');
        });

        await check('signed out, or signed in with no key or computer: Exchange\'s price alone', async () => {
            const anon = await get(`/experts/${ID}`);
            assert.match(anon.text, /<b>Version 1 costs about \$0\.015 a run<\/b><small>4 model calls on Cheap One, at OpenVibe\.Exchange prices\.<\/small>/);
            assert.ok(!anon.text.includes('your own key'));
            const theirs = await get(`/experts/${ID}`, other);
            assert.match(theirs.text, /<b>Version 1 costs about \$0\.015 a run<\/b>/);
            assert.ok(!theirs.text.includes('your own key'), 'Bo never sees Ada\'s');
            assert.deepStrictEqual(x.ai().map((q) => q.auth), ['ada', 'bo'], 'signed out, AI was not asked');
        });

        await check('a computer\'s name is the person\'s own words, shown as text', async () => {
            answers.bo = answerOf({ machines: [machineRow('llama3.1:8b', '<b>Bo\'s</b> rig')] });
            t.ctx.expertPrices = createExpertPrices({ config: { ...t.config, ai: { ...t.config.ai, exchangeUrl: EXCHANGE, url: AI, expertOwnPrices: true } }, getKey: async () => 'svc', fetchImpl });
            const r = await get('/experts/bp_purchase_researcher', other);
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<b>On your computer &lt;b&gt;Bo(&#39;|&#x27;)s&lt;\/b&gt; rig, version \d+ runs free<\/b><small>4 model calls on llama3\.1:8b\. On OpenVibe\.Exchange credits it is about \$0\.\d+ a run\.<\/small>/);
        });

        await check('signed in with a key, the install screen shows and holds the yes to Exchange\'s price, not their own (main #970)', async () => {
            const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
            const cookie = tokens[person.username] = tokens[person.username] || t.signIn(person);
            const screen = await t.get(`/experts/${ID}/install?version=1`, { cookie });
            assert.strictEqual(screen.status, 200, screen.text.slice(0, 300));
            assert.match(screen.text, /<b>Version 1 costs about \$0\.015 a run<\/b><small>4 model calls on Cheap One, at OpenVibe\.Exchange prices\.<\/small>/);
            assert.ok(!screen.text.includes('your own key'), 'a run reaches their key only when their settings send it there');
            assert.strictEqual((/name="price" value="([^"]*)"/.exec(screen.text) || [])[1], '0.015');
            const yes = await t.get(`/experts/${ID}/install`, { cookie, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'c', agreed: 'all', price: '0.015' } });
            assert.strictEqual(yes.status, 303, yes.text.slice(0, 400));
            const rows = (await t.ctx.s.db.query('SELECT version FROM agent_installs WHERE owner = $1', [`user:${person.subject}`])).rows;
            assert.deepStrictEqual(rows.map((r) => Number(r.version)), [1]);
            assert.deepStrictEqual(x.ai().map((q) => q.auth), ['ada', 'bo', 'bo'], 'the install screen and its yes never ask AI');
        });

        await check('a retired version has no price on their own key either: it takes no new run (main #982)', async () => {
            t.ctx.expertPrices = createExpertPrices({ config: { ...t.config, ai: { ...t.config.ai, exchangeUrl: EXCHANGE, url: AI, expertOwnPrices: true } }, getKey: async () => 'svc', fetchImpl });
            const before = await get(`/experts/${ID}?version=1`, person);
            assert.match(before.text, /<b>With your own key, version 1 costs you no Vibes<\/b>/);
            await t.ctx.s.db.query("UPDATE agent_blueprint_versions SET state = 'retired' WHERE blueprint_id = $1 AND version = 1", [ID]);
            const page = await get(`/experts/${ID}?version=1`, person);
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('ex-price') && !page.text.includes('your own key'), 'no price line, Exchange\'s or theirs');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
