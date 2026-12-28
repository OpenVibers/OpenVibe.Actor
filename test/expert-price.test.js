'use strict';
/**
 * An Expert's price a run (plan 254): Exchange's catalog, read through openvibe-sdk/exchange, becomes the Dispatcher's
 * choices, and openvibe-sdk/agents/blueprint's estimate() prices the version on the page. Off by default; a failed
 * read keeps the last good catalog; the page of version 1 and of version 2 each show their own price.
 *   node test/expert-price.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const configLib = require('../server/config');
const blueprints = require('../server/agents/blueprints');
const { createExpertPrices, choicesOf, priceOf, slugOfModel } = require('../server/agents/expert-price');
const { dollars } = require('../server/http/expert-pages');

const ID = 'bp_stream_producer';
const offer = (inUsd, outUsd, o = {}) => ({ status: 'up', price: { in: inUsd, out: outUsd, per: '1M tokens', currency: 'USD' }, ...o });
const CATALOG = {
    models: [
        // The cheapest that can use tools: 4 turns of 2000 in and 800 out at $1 and $2 a million = $0.0144.
        { slug: 'acme/cheap', name: 'Cheap One', family: 'Acme', kind: 'chat', context: 128000, capabilities: { tools: true, json: true, vision: false }, offers: [offer(1, 2), offer(3, 3)] },
        // Sees pictures: $3 and $6 a million = $0.0432 a run.
        { slug: 'acme/eyes', name: 'Eyes', family: 'Acme', kind: 'chat', context: 128000, capabilities: { tools: true, vision: true }, offers: [offer(3, 6), offer(0.1, 0.1, { status: 'down' })] },
        // Cheaper, but no tools: never the price of an Expert that uses them.
        { slug: 'acme/talk', name: 'Talk Only', family: 'Acme', kind: 'chat', context: 8000, capabilities: { tools: false }, offers: [offer(0.1, 0.1)] },
        { slug: 'acme/embed', name: 'Embed', kind: 'embedding', capabilities: {}, offers: [offer(0.01, 0)] },
    ],
};

// Lets a read that went behind the page finish: its stand-in Exchange answers at once, so a few turns are enough.
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function exchange(catalog = CATALOG) {
    const seen = [];
    let fail = false;
    const fetchImpl = async (url, o = {}) => {
        seen.push({ url: String(url), auth: (o.headers || {}).Authorization || null });
        if (fail) return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
        return new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    return { seen, fetchImpl, fail: (on) => { fail = on; } };
}

(async () => {
    const stock = require('../experts/stream-producer.json');

    await check('the catalog as choices: the cheapest live priced offer on credits; no embeddings, no down offer', async () => {
        const list = choicesOf(CATALOG);
        assert.deepStrictEqual(list.map((c) => [c.id, c.rung, c.price.in, c.price.out]), [
            ['acme/cheap', 'credits', 1, 2], ['acme/eyes', 'credits', 3, 6], ['acme/talk', 'credits', 0.1, 0.1]]);
        assert.deepStrictEqual(list[1].caps, ['tools', 'vision']);
    });

    await check('estimate(): the cheapest model that can use its tools, four turns; a free offer adds the allowance', async () => {
        assert.deepStrictEqual(priceOf(stock, choicesOf(CATALOG)), { usd: 0.0144, model: 'Cheap One', turns: 4, free: false });
        const seeing = { ...stock, brain: { ...stock.brain, caps: ['vision'] } };
        assert.deepStrictEqual(priceOf(seeing, choicesOf(CATALOG)), { usd: 0.0432, model: 'Eyes', turns: 4, free: false });
        const freeToo = { models: [{ ...CATALOG.models[0], offers: [offer(1, 2), offer(2, 3, { free_tier: true })] }] };
        assert.deepStrictEqual(priceOf(stock, choicesOf(freeToo)), { usd: 0.0144, model: 'Cheap One', turns: 4, free: true }, 'the paid price, and the allowance beside it');
        assert.strictEqual(priceOf(stock, choicesOf({ models: [CATALOG.models[2]] })), null, 'nothing it may use: no price at all');
    });

    await check('cheapest-weighted-offer: two live offers of one model are ranked by the run they price, not by in+out', async () => {
        // $2/$1 sums to 3 and $1/$2.20 to 3.2, but four turns of 2000 in and 800 out cost $0.0192 on the first and
        // $0.01504 on the second: the card says about $0.016, never $0.020.
        const twoOffers = { models: [{ ...CATALOG.models[0], offers: [offer(2, 1), offer(1, 2.2)] }] };
        assert.deepStrictEqual(choicesOf(twoOffers).map((c) => [c.rung, c.price.in, c.price.out]), [['credits', 1, 2.2]]);
        const p = priceOf(stock, choicesOf(twoOffers));
        assert.deepStrictEqual(p, { usd: 0.01504, model: 'Cheap One', turns: 4, free: false });
        assert.strictEqual(dollars(p.usd), '$0.016');
        const reversed = { models: [{ ...CATALOG.models[0], offers: [offer(1, 2.2), offer(2, 1)] }] };
        assert.deepStrictEqual(priceOf(stock, choicesOf(reversed)), p, 'the order Exchange lists them in does not matter');
    });

    await check('weighted-offer: $3 in/$0 out sums lower than $0/$4 out, but four turns cost $0.024 against $0.0128', async () => {
        // The review's case on #933: offer A is $3 a million in and nothing out, B nothing in and $4 out. By in+out A (3)
        // beats B (4); for four turns of 2000 in and 800 out A costs $0.024 and B $0.0128, so the price is B's.
        const a = offer(3, 0);
        const b = offer(0, 4);
        for (const offers of [[a, b], [b, a]]) {
            const one = { models: [{ ...CATALOG.models[0], offers }] };
            assert.deepStrictEqual(choicesOf(one).map((c) => [c.rung, c.price.in, c.price.out]), [['credits', 0, 4]]);
            const p = priceOf(stock, choicesOf(one));
            assert.deepStrictEqual(p, { usd: 0.0128, model: 'Cheap One', turns: 4, free: false });
            assert.strictEqual(dollars(p.usd), '$0.013');
        }
        // The same two prices on two models: estimate() (dispatch.ladder) weighs them by the turn's tokens too.
        const two = { models: [
            { ...CATALOG.models[0], slug: 'acme/in-heavy', name: 'In Heavy', offers: [a] },
            { ...CATALOG.models[0], slug: 'acme/out-heavy', name: 'Out Heavy', offers: [b] }] };
        assert.deepStrictEqual(priceOf(stock, choicesOf(two)), { usd: 0.0128, model: 'Out Heavy', turns: 4, free: false });
    });

    await check('an exact pick is priced on its own model, or not at all, never on a cheaper one', async () => {
        const pinned = (model) => ({ ...stock, brain: { ...stock.brain, pick: 'exact', model } });
        // The run is on the pinned model (blueprints.contactOf), so the page prices that one: Eyes, $0.0432.
        assert.deepStrictEqual(priceOf(pinned('acme/eyes'), choicesOf(CATALOG)), { usd: 0.0432, model: 'Eyes', turns: 4, free: false });
        assert.deepStrictEqual(priceOf(pinned('Acme/Eyes:q4@2026-01'), choicesOf(CATALOG)), { usd: 0.0432, model: 'Eyes', turns: 4, free: false }, 'an exact id is its catalog slug');
        assert.strictEqual(priceOf(pinned('other/pricey'), choicesOf(CATALOG)), null, 'a model the catalog does not offer: no price');
        assert.strictEqual(priceOf(pinned('acme/talk'), choicesOf(CATALOG)), null, 'a pinned model that cannot use its tools: no price');
        assert.deepStrictEqual(['org/m', 'org/m@rev', 'org/m:q4@rev', 'Org/My Model'].map(slugOfModel), ['org/m', 'org/m', 'org/m', 'org/my-model']);
    });

    await check('only a chat model prices a run: a cheap video, audio or speech model never does', async () => {
        // An Expert with no tools (purchase-researcher, job-researcher, compute-buyer) can run on any chat model, so a
        // non-chat model at a hundredth of the price was the cheapest: "about $0.0002 a run, on Clips".
        const noTools = require('../experts/purchase-researcher.json');
        assert.strictEqual(noTools.hands.tools.length, 0);
        const others = ['video', 'audio', 'speech', 'tts', 'rerank', 'music'].map((kind) => ({ slug: `acme/${kind}`, name: `Clips ${kind}`, kind, capabilities: {}, offers: [offer(0.01, 0.01)] }));
        const mixed = { models: [...CATALOG.models, ...others] };
        assert.deepStrictEqual(choicesOf(mixed).map((c) => c.id), ['acme/cheap', 'acme/eyes', 'acme/talk']);
        assert.deepStrictEqual(priceOf(noTools, choicesOf(mixed)), { usd: 0.00112, model: 'Talk Only', turns: 4, free: false });
    });

    await check('a negative or unreadable price is no price, never the cheapest', async () => {
        const odd = { models: [
            { slug: 'acme/neg', name: 'Negative', kind: 'chat', capabilities: { tools: true }, offers: [offer(-5, -5), offer('n/a', 1)] },
            CATALOG.models[0]] };
        assert.deepStrictEqual(choicesOf(odd).map((c) => c.id), ['acme/cheap']);
        assert.deepStrictEqual(priceOf(stock, choicesOf(odd)), { usd: 0.0144, model: 'Cheap One', turns: 4, free: false });
    });

    await check('the price a run is the exact sum, so rounding up on the page never reads lower', async () => {
        // A turn of $0.0002502 is $0.00025 at estimate()'s micro-dollar: four were $0.0010 on the page, not $0.0011.
        const near = { models: [{ slug: 'acme/near', name: 'Near', kind: 'chat', capabilities: { tools: true }, offers: [offer(0.1, 0.06275)] }] };
        const p = priceOf(stock, choicesOf(near));
        assert.strictEqual(p.usd, 0.0010008);
        assert.strictEqual(dollars(p.usd), '$0.0011');
        // A paid model at a hundredth of a cent a million is still paid: never "$0" a run.
        const tiny = { models: [{ slug: 'acme/tiny', name: 'Tiny', kind: 'chat', capabilities: { tools: true }, offers: [offer(0.0001, 0.0001)] }] };
        assert.strictEqual(dollars(priceOf(stock, choicesOf(tiny)).usd), '$0.0001');
    });

    await check('a price on the page is rounded up, never down', async () => {
        assert.deepStrictEqual([0.0144, 0.015, 0.0432, 0.00012, 1.234, 0].map(dollars), ['$0.015', '$0.015', '$0.044', '$0.0002', '$1.24', '$0']);
    });

    await check('off by default; on, without a key, it asks Exchange nothing', async () => {
        assert.strictEqual(configLib.load({ NODE_ENV: 'test' }).ai.expertPrices, false);
        assert.strictEqual(configLib.load({ NODE_ENV: 'test', ACTOR_EXPERT_PRICES: '1' }).ai.expertPrices, true);
        const x = exchange();
        const prices = createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, fetchImpl: x.fetchImpl });
        assert.strictEqual(await prices.perRun(stock), null);
        assert.strictEqual(x.seen.length, 0);
    });

    await check('the catalog through the Exchange client: one read with the key, kept ten minutes, the last good kept on a failure', async () => {
        const x = exchange();
        let at = 0;
        const prices = createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'svc-token', fetchImpl: x.fetchImpl, now: () => at });
        const [a, b] = await Promise.all([prices.perRun(stock), prices.perRun(stock)]);
        assert.deepStrictEqual([a.usd, b.usd], [0.0144, 0.0144]);
        assert.deepStrictEqual(x.seen, [{ url: 'https://api.exchange.test/api/v1/exchange/catalog', auth: 'Bearer svc-token' }], 'one read for both');
        at = 11 * 60_000;
        x.fail(true);
        assert.strictEqual((await prices.perRun(stock)).usd, 0.0144, 'a stale catalog answers at once');
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(x.seen.length, 2, 'and a fresh read went behind it');
        assert.strictEqual((await prices.perRun(stock)).usd, 0.0144, 'a failed read keeps the last good catalog');
        assert.strictEqual(x.seen.length, 2, 'and is not tried again within the minute');
        const down = exchange();
        down.fail(true);
        let t2 = 0;
        const cold = createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'k', fetchImpl: down.fetchImpl, now: () => t2 });
        assert.deepStrictEqual([await cold.perRun(stock), await cold.perRun(stock), down.seen.length], [null, null, 1], 'Exchange down: one try a minute');
        t2 = 61_000;
        await cold.perRun(stock);
        assert.strictEqual(down.seen.length, 2);
        // Exchange hangs after the first failed read: a retry a minute on is read behind the page, never waited for.
        let hold = null;
        let n = 0;
        const slow = async () => { n += 1; if (n === 1) return new Response('{}', { status: 503 }); return new Promise((r) => { hold = r; }); };
        let t3 = 0;
        const later = createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'k', fetchImpl: slow, now: () => t3 });
        assert.strictEqual(await later.perRun(stock), null, 'the first read failed');
        t3 = 61_000;
        const raced = await Promise.race([later.perRun(stock), new Promise((r) => setImmediate(() => r('waited')))]);
        assert.strictEqual(raced, null, 'the page answered without waiting for the retry');
        assert.strictEqual(n, 2, 'and the retry went out');
        hold(new Response(JSON.stringify(CATALOG), { status: 200, headers: { 'content-type': 'application/json' } }));
        // Exchange fails for longer than an hour: the last good catalog is no longer shown as the price, and a
        // successful read brings the price back.
        const gone = exchange();
        let t4 = 0;
        const aged = createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'k', fetchImpl: gone.fetchImpl, now: () => t4 });
        assert.strictEqual((await aged.perRun(stock)).usd, 0.0144);
        gone.fail(true);
        t4 = 59 * 60_000;
        assert.strictEqual((await aged.perRun(stock)).usd, 0.0144, 'within the hour the last good catalog answers');
        await settle();
        t4 = 30 * 24 * 3600_000;
        assert.strictEqual(await aged.perRun(stock), null, 'a month later, after every read failed: no price');
        await settle();
        gone.fail(false);
        t4 += 61_000;
        await aged.perRun(stock);
        await settle();
        assert.strictEqual((await aged.perRun(stock)).usd, 0.0144, 'Exchange back: the price is back');
        const empty = createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'k', fetchImpl: exchange({ models: [] }).fetchImpl });
        assert.strictEqual(await empty.perRun(stock), null, 'an empty catalog prices nothing');
    });

    const t = await boot();
    try {
        await check('switched off (the default), an Expert\'s page shows no price', async () => {
            assert.strictEqual(t.ctx.expertPrices, null);
            const r = await t.get(`/experts/${ID}`);
            assert.strictEqual(r.status, 200);
            assert.ok(!/a run</.test(r.text) && !r.text.includes('ex-price'));
        });

        await check('on, each version\'s page shows the price of that version', async () => {
            const x = exchange();
            t.ctx.expertPrices = createExpertPrices({ config: t.config, getKey: async () => 'svc-token', fetchImpl: x.fetchImpl });
            const v1 = (await blueprints.get(t.ctx.s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(t.ctx.s, 'service:actor', ID, { ...v1, brain: { ...v1.brain, caps: ['vision'] } });
            assert.strictEqual((await blueprints.publish(t.ctx.s, 'service:actor', ID)).doc.version, 2);
            const one = await t.get(`/experts/${ID}?version=1`);
            assert.match(one.text, /<b>Version 1 costs about \$0\.015 a run<\/b><small>4 model calls on Cheap One, at OpenVibe\.Exchange prices\.<\/small>/);
            const two = await t.get(`/experts/${ID}`);
            assert.match(two.text, /<b>Version 2 costs about \$0\.044 a run<\/b><small>4 model calls on Eyes, at OpenVibe\.Exchange prices\.<\/small>/);
            assert.ok(x.seen.every((q) => q.url.startsWith(`${t.config.ai.exchangeUrl}/`)), 'only the configured Exchange');
        });

        await check('a version pinned to one model shows that model\'s price; pinned to one Exchange does not offer, none', async () => {
            const x = exchange();
            t.ctx.expertPrices = createExpertPrices({ config: t.config, getKey: async () => 'svc-token', fetchImpl: x.fetchImpl });
            const cur = (await blueprints.get(t.ctx.s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(t.ctx.s, 'service:actor', ID, { ...cur, brain: { ...cur.brain, pick: 'exact', model: 'acme/eyes' } });
            const v3 = (await blueprints.publish(t.ctx.s, 'service:actor', ID)).doc.version;
            await blueprints.saveDraft(t.ctx.s, 'service:actor', ID, { ...cur, brain: { ...cur.brain, pick: 'exact', model: 'other/pricey' } });
            const v4 = (await blueprints.publish(t.ctx.s, 'service:actor', ID)).doc.version;
            const three = await t.get(`/experts/${ID}?version=${v3}`);
            assert.match(three.text, new RegExp(`<b>Version ${v3} costs about \\$0\\.044 a run</b><small>4 model calls on Eyes,`));
            const four = await t.get(`/experts/${ID}?version=${v4}`);
            assert.strictEqual(four.status, 200);
            assert.ok(!four.text.includes('ex-price'), 'no price rather than the cheapest model\'s');
        });

        await check('Exchange unreachable: the page still answers, with no price', async () => {
            const x = exchange();
            x.fail(true);
            t.ctx.expertPrices = createExpertPrices({ config: t.config, getKey: async () => 'svc-token', fetchImpl: x.fetchImpl });
            const r = await t.get(`/experts/${ID}`);
            assert.strictEqual(r.status, 200);
            assert.ok(!r.text.includes('ex-price'));
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
