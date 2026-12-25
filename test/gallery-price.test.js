'use strict';
/**
 * The gallery's price on each card (plan 254): GET /api/v1/gallery (the list Design's gallery reads) and
 * GET /api/v1/gallery/:id carry `price`, one run of the version the card names, and Actor's own /experts cards show it.
 * Off by default; null when no price is known (never free, never $0); a kept list never holds an old price.
 *   node test/gallery-price.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const { createExpertPrices } = require('../server/agents/expert-price');

const ID = 'bp_stream_producer';
const offer = (inUsd, outUsd, o = {}) => ({ status: 'up', price: { in: inUsd, out: outUsd, per: '1M tokens', currency: 'USD' }, ...o });
const CATALOG = {
    models: [
        // The cheapest that can use tools: 4 turns of 2000 in and 800 out at $1 and $2 a million = $0.0144.
        { slug: 'acme/cheap', name: 'Cheap One', family: 'Acme', kind: 'chat', context: 128000, capabilities: { tools: true }, offers: [offer(1, 2)] },
        // Sees pictures: $3 and $6 a million = $0.0432 a run.
        { slug: 'acme/eyes', name: 'Eyes', family: 'Acme', kind: 'chat', context: 128000, capabilities: { tools: true, vision: true }, offers: [offer(3, 6)] },
    ],
};

function exchange(catalog = CATALOG) {
    const seen = [];
    let fail = false;
    const fetchImpl = async (url) => {
        seen.push(String(url));
        if (fail) return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
        return new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    return { seen, fetchImpl, fail: (on) => { fail = on; } };
}

const cardHtml = (text, id) => {
    const m = new RegExp(`<a class="ex-card" href="/experts/${id}">[\\s\\S]*?</a>`).exec(text);
    assert.ok(m, `the gallery has a card for ${id}`);
    return m[0];
};

(async () => {
    const t = await boot();
    const reader = (x, o = {}) => createExpertPrices({ config: t.config, getKey: async () => 'svc-token', fetchImpl: x.fetchImpl, ...o });
    try {
        await check('switched off (the default): every card says price null, and Exchange is never asked', async () => {
            assert.strictEqual(t.ctx.expertPrices, null);
            const r = await t.get('/api/v1/gallery');
            assert.strictEqual(r.status, 200, r.text);
            const list = r.json().experts;
            assert.ok(list.length >= 10);
            assert.ok(list.every((c) => c.price === null), 'null, not a missing field and not $0');
            assert.strictEqual((await t.get(`/api/v1/gallery/${ID}`)).json().price, null);
            const page = await t.get('/experts');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('ex-card-price'));
        });

        await check('on: a list kept from before the switch still gets each version\'s price, one Exchange read for reads at once', async () => {
            const x = exchange();
            t.ctx.expertPrices = reader(x);
            const [a, b, page] = await Promise.all([t.get('/api/v1/gallery'), t.get('/api/v1/gallery'), t.get('/experts')]);
            assert.strictEqual(x.seen.length, 1, 'one catalog read for three requests');
            for (const r of [a, b]) {
                const sp = r.json().experts.find((c) => c.id === ID);
                assert.deepStrictEqual(sp.price, { version: 1, usd: 0.0144, shown: '$0.015', currency: 'USD', free: false, turns: 4, model: 'Cheap One' });
                assert.ok(r.json().experts.every((c) => c.price === null || c.price.version === c.version), 'a price names the version its card opens');
            }
            assert.match(cardHtml(page.text, ID), /<span class="ex-card-price">About \$0\.015 a run<\/span>/);
        });

        await check('each version has its own price: the new version on the card, ?version=1 its own', async () => {
            t.ctx.expertPrices = reader(exchange());
            const v1 = (await blueprints.get(t.ctx.s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(t.ctx.s, 'service:actor', ID, { ...v1, brain: { ...v1.brain, caps: ['vision'] } });
            assert.strictEqual((await blueprints.publish(t.ctx.s, 'service:actor', ID)).doc.version, 2);
            const one = (await t.get(`/api/v1/gallery/${ID}?version=1`)).json();
            assert.deepStrictEqual([one.blueprint.version, one.price.version, one.price.shown], [1, 1, '$0.015']);
            const two = (await t.get(`/api/v1/gallery/${ID}`)).json();
            assert.deepStrictEqual([two.blueprint.version, two.price.version, two.price.shown, two.price.model], [2, 2, '$0.044', 'Eyes']);
            const page = await t.get('/experts');
            assert.match(cardHtml(page.text, ID), /<span class="ex-card-price">About \$0\.044 a run<\/span>/);
            // The list is kept a minute: whichever version a card names, its price is that version's.
            for (const c of (await t.get('/api/v1/gallery')).json().experts) if (c.price) assert.strictEqual(c.price.version, c.version, c.id);
        });

        await check('specific-version-card-price-agree: ?version=1 with version 2 published names version 1 on the card, its price and its blueprint; latest says 2 apart', async () => {
            t.ctx.expertPrices = reader(exchange());
            const one = (await t.get(`/api/v1/gallery/${ID}?version=1`)).json();
            assert.deepStrictEqual([one.version, one.blueprint.version, one.price && one.price.version, one.latest], [1, 1, 1, 2], JSON.stringify({ version: one.version, latest: one.latest }));
            assert.deepStrictEqual([one.name, one.summary], [one.blueprint.name, one.blueprint.summary], 'the card\'s words are the version it names');
            const two = (await t.get(`/api/v1/gallery/${ID}`)).json();
            assert.deepStrictEqual([two.version, two.blueprint.version, two.price && two.price.version, two.latest], [2, 2, 2, 2]);
            // The list's cards are each Expert's newest (kept a minute, so whichever was newest then): version and latest agree, so does the price.
            for (const c of (await t.get('/api/v1/gallery')).json().experts) {
                assert.strictEqual(c.version, c.latest, c.id);
                if (c.price) assert.strictEqual(c.price.version, c.version, c.id);
            }
        });

        await check('a version pinned to a model Exchange does not offer has no price, not the cheapest one\'s', async () => {
            t.ctx.expertPrices = reader(exchange());
            const cur = (await blueprints.get(t.ctx.s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(t.ctx.s, 'service:actor', ID, { ...cur, brain: { ...cur.brain, pick: 'exact', model: 'other/pricey' } });
            const v = (await blueprints.publish(t.ctx.s, 'service:actor', ID)).doc.version;
            assert.strictEqual((await t.get(`/api/v1/gallery/${ID}?version=${v}`)).json().price, null);
            assert.ok(!cardHtml((await t.get('/experts')).text, ID).includes('ex-card-price'));
        });

        await check('Exchange down: the gallery still answers, every price null, nothing called free', async () => {
            const x = exchange();
            x.fail(true);
            t.ctx.expertPrices = reader(x);
            const r = await t.get('/api/v1/gallery');
            assert.strictEqual(r.status, 200);
            assert.ok(r.json().experts.every((c) => c.price === null));
            const page = await t.get('/experts');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('ex-card-price') && !/free on your allowance/i.test(page.text));
        });

        await check('a catalog over an hour old, every read since failed: no price on any card', async () => {
            const x = exchange();
            let at = 0;
            t.ctx.expertPrices = reader(x, { now: () => at });
            assert.ok((await t.get('/api/v1/gallery')).json().experts.some((c) => c.price && c.price.shown));
            x.fail(true);
            at = 2 * 3600_000;
            assert.ok((await t.get('/api/v1/gallery')).json().experts.every((c) => c.price === null));
        });

        await check('only the free allowance can run it: free, with no dollar amount', async () => {
            const freeOnly = { models: [{ ...CATALOG.models[0], offers: [{ status: 'up', free_tier: true }] }] };
            t.ctx.expertPrices = reader(exchange(freeOnly));
            const bb = (await t.get('/api/v1/gallery/bp_budget_coach')).json();
            assert.deepStrictEqual(bb.price && [bb.price.usd, bb.price.shown, bb.price.free], [null, null, true], JSON.stringify(bb.price));
            assert.match(cardHtml((await t.get('/experts')).text, 'bp_budget_coach'), /<span class="ex-card-price">Free on your allowance<\/span>/);
        });

        await check('a retired version has no price on the API or its page, as it takes no new run; the newest keeps its own', async () => {
            t.ctx.expertPrices = reader(exchange());
            const before = await t.get(`/experts/${ID}?version=1`);
            assert.match(before.text, /Version 1 costs about \$0\.015 a run/);
            await t.ctx.s.db.query("UPDATE agent_blueprint_versions SET state = 'retired' WHERE blueprint_id = $1 AND version = 1", [ID]);
            const one = (await t.get(`/api/v1/gallery/${ID}?version=1`)).json();
            assert.deepStrictEqual([one.blueprint.version, one.blueprint.state, one.price], [1, 'retired', null]);
            const page = await t.get(`/experts/${ID}?version=1`);
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('ex-price') && !/a run</.test(page.text), 'no price line on a retired version');
            const two = (await t.get(`/api/v1/gallery/${ID}?version=2`)).json();
            assert.deepStrictEqual([two.blueprint.state, two.price && two.price.version, two.price && two.price.shown], ['published', 2, '$0.044']);
        });

        await check('with grades on (#985) a card carries its version\'s grade and price together; an unread grade keeps 15 s and still prices', async () => {
            const DEBT = 'bp_debt_planner';
            const s = t.ctx.s;
            const realNow = Date.now;
            let shift = 61_000; // past the minute the earlier checks' list was kept
            Date.now = () => realNow() + shift;
            const many = s.db.many.bind(s.db);
            let gradeFails = false;
            s.db.many = async (sql, params) => {
                if (gradeFails && /FROM expert_checks/.test(sql)) throw new Error('database gone');
                return many(sql, params);
            };
            t.ctx.config.expert.grades = true;
            try {
                t.ctx.expertPrices = reader(exchange());
                await s.db.query(`INSERT INTO expert_checks (blueprint_id, version, example, ask, good, answer, score, level, model, cost_usd)
                    VALUES ($1, 1, 0, 'ask', 'good', 'An answer.', 4, 'Good', 'test', 0)`, [DEBT]);
                const r = await t.get('/api/v1/gallery');
                assert.strictEqual(r.json().grades, 'ok');
                const card = r.json().experts.find((c) => c.id === DEBT);
                assert.deepStrictEqual([card.version, card.grade && card.grade.version, card.grade && card.grade.mean, card.price && card.price.version], [1, 1, 4, 1], JSON.stringify(card));
                assert.ok(card.price.shown, 'a dollar figure');
                const one = (await t.get(`/api/v1/gallery/${DEBT}`)).json();
                assert.deepStrictEqual([one.grades, one.grade && one.grade.mean, one.price && one.price.version], ['ok', 4, 1]);
                const html = cardHtml((await t.get('/experts')).text, DEBT);
                assert.match(html, /<span class="ex-card-grade">Checked on its examples: 4\.0 of 5<\/span>/);
                assert.match(html, /<span class="ex-card-price">About \$[0-9.]+ a run/);

                gradeFails = true;
                shift += 61_000;
                const miss = await t.get('/api/v1/gallery');
                assert.strictEqual(miss.json().grades, 'unread');
                const age = Number((/^public, max-age=(\d+)$/.exec(miss.headers.get('cache-control') || '') || [])[1]);
                assert.ok(age >= 10 && age <= 15, `an unread list: what is left of 15 s, not a minute (${miss.headers.get('cache-control')})`);
                const m = miss.json().experts.find((c) => c.id === DEBT);
                assert.deepStrictEqual([m.grade, m.price && m.price.version], [null, 1], 'no grade read, the price still worked out');
                // A price read later on the same kept list (Exchange now down) is worked out again, not kept.
                const down = exchange();
                down.fail(true);
                t.ctx.expertPrices = reader(down);
                shift += 1_000;
                assert.ok((await t.get('/api/v1/gallery')).json().experts.every((c) => c.price === null));
            } finally {
                Date.now = realNow;
                s.db.many = many;
                t.ctx.config.expert.grades = false;
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
