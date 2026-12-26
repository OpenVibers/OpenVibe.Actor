'use strict';
/**
 * The price on the install screen (plan 254): /experts/:id/install?version=N shows the same price a run as that
 * version's page, beside what it may do, and the form carries it. The yes counts only for that price: it is read again
 * right before the install, and a price that moved, a form from before prices were carried, or a price that can no
 * longer be read shows the screen again as it is now. Off by default, nothing changes.
 *   node test/expert-install-price.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const { createExpertPrices } = require('../server/agents/expert-price');
const { priceKey } = require('../server/http/expert-pages');

const ID = 'bp_stream_producer';
const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const offer = (inUsd, outUsd) => ({ status: 'up', price: { in: inUsd, out: outUsd, per: '1M tokens', currency: 'USD' } });
const model = (slug, name, caps, o) => ({ slug, name, family: 'Acme', kind: 'chat', context: 128000, capabilities: caps, offers: [o] });
// Version 1 runs on Cheap One ($0.0144 a run, shown $0.015); version 2 needs vision, so Eyes ($0.0432, shown $0.044).
const CATALOG = { models: [model('acme/cheap', 'Cheap One', { tools: true }, offer(1, 2)), model('acme/eyes', 'Eyes', { tools: true, vision: true }, offer(3, 6))] };
// Exchange raised Cheap One to $2 and $4 a million: $0.0288 a run, shown $0.029.
const RAISED = { models: [model('acme/cheap', 'Cheap One', { tools: true }, offer(2, 4)), CATALOG.models[1]] };

function exchange(catalog) {
    let fail = false;
    const fetchImpl = async () => (fail
        ? new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } }));
    return { fetchImpl, fail: (on) => { fail = on; } };
}
const priceOn = (catalog) => createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'svc', fetchImpl: exchange(catalog).fetchImpl });
const priceBlock = (text) => (/<p class="ex-check ex-price">[\s\S]*?<\/p>/.exec(text) || [null])[0];
const carried = (text) => (/name="price" value="([^"]*)"/.exec(text) || [])[1];

(async () => {
    await check('the price a form carries: none, the allowance only, or the dollars shown', async () => {
        assert.deepStrictEqual([null, { usd: null, free: true }, { usd: 0.0144, free: false }, { usd: 0.0144, free: true }].map(priceKey),
            ['none', 'free', '0.015', '0.015+free']);
    });

    const t = await boot();
    const s = t.ctx.s;
    const installed = async (u) => (await s.db.query('SELECT version FROM agent_installs WHERE owner = $1', [`user:${u.subject}`])).rows.map((r) => Number(r.version));
    const yes = (u, form) => t.get(`/experts/${ID}/install`, { as: u, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'c', agreed: 'all', ...form } });
    try {
        await check('switched off (the default): no price on the screen, and a yes installs as before', async () => {
            assert.strictEqual(t.ctx.expertPrices, null);
            const u = t.network.addUser('price-off');
            const screen = await t.get(`/experts/${ID}/install?version=1`, { as: u });
            assert.strictEqual(screen.status, 200);
            assert.ok(!screen.text.includes('ex-price') && screen.text.includes('Install version 1 and let it do only what is listed above</span>'));
            assert.strictEqual(carried(screen.text), 'none');
            const old = await t.get(`/experts/${ID}/install`, { as: u, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'c', agreed: 'all' } });
            assert.strictEqual(old.status, 303, 'a form with no price field, off: installs');
            assert.deepStrictEqual(await installed(u), [1]);
        });

        const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
        await blueprints.saveDraft(s, 'service:actor', ID, { ...v1, brain: { ...v1.brain, caps: ['vision'] } });
        assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);

        await check('on: each version\'s install screen shows the same price as its page, beside what it may do', async () => {
            t.ctx.expertPrices = priceOn(CATALOG);
            const u = t.network.addUser('price-read');
            for (const [v, shown] of [[1, '$0.015'], [2, '$0.044']]) {
                const page = await t.get(`/experts/${ID}?version=${v}`);
                const screen = await t.get(`/experts/${ID}/install?version=${v}`, { as: u });
                assert.strictEqual(screen.status, 200, screen.text.slice(0, 300));
                assert.ok(priceBlock(screen.text).includes(`Version ${v} costs about ${shown} a run`), priceBlock(screen.text));
                assert.strictEqual(priceBlock(screen.text), priceBlock(page.text), 'word for word the page\'s price');
                const may = screen.text.slice(screen.text.indexOf('What it may do'), screen.text.indexOf('ex-agree'));
                assert.ok(may.includes('ex-price'), 'in the part that says what it may do, before the yes');
                assert.strictEqual(carried(screen.text), shown.slice(1));
                assert.ok(screen.text.includes(`Install version ${v} and let it do only what is listed above, at the price shown</span>`));
            }
        });

        await check('a yes to the price shown installs that version', async () => {
            const u = t.network.addUser('price-yes');
            const r = await yes(u, { price: '0.015' });
            assert.strictEqual(r.status, 303, r.text.slice(0, 400));
            assert.deepStrictEqual(await installed(u), [1]);
        });

        await check('the price rose between the screen and the yes: nothing installed, the screen again with the new price', async () => {
            const u = t.network.addUser('price-rose');
            const screen = await t.get(`/experts/${ID}/install?version=1`, { as: u });
            assert.strictEqual(carried(screen.text), '0.015');
            t.ctx.expertPrices = priceOn(RAISED);
            const r = await yes(u, { price: carried(screen.text) });
            assert.strictEqual(r.status, 409, r.text.slice(0, 400));
            assert.ok(r.text.includes('The price is not the one you said yes to.'));
            assert.ok(priceBlock(r.text).includes('Version 1 costs about $0.029 a run'));
            assert.strictEqual(carried(r.text), '0.029');
            assert.ok(r.text.includes('name="version" value="1"'), 'still the version read');
            assert.deepStrictEqual(await installed(u), [], 'no install on the old price');
            const again = await yes(u, { price: carried(r.text) });
            assert.strictEqual(again.status, 303, 'a yes to the new price installs');
            assert.deepStrictEqual(await installed(u), [1]);
        });

        await check('a form from before prices were carried agrees to no price: the screen with the price, nothing installed', async () => {
            t.ctx.expertPrices = priceOn(CATALOG);
            const u = t.network.addUser('price-old-form');
            const r = await t.get(`/experts/${ID}/install`, { as: u, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'c', agreed: 'all' } });
            assert.strictEqual(r.status, 409);
            assert.ok(priceBlock(r.text).includes('$0.015'));
            assert.deepStrictEqual(await installed(u), []);
        });

        await check('a refusal shows the price too', async () => {
            const u = t.network.addUser('price-no');
            const r = await yes(u, { price: '0.015', agreed: '' });
            assert.strictEqual(r.status, 422);
            assert.ok(r.text.includes('Say yes to what it may do first.') && priceBlock(r.text).includes('$0.015'));
            assert.deepStrictEqual(await installed(u), []);
        });

        await check('the cached price is past its ten minutes at the yes and Exchange raised it: the yes waits for the new read, nothing installed', async () => {
            let clock = 5_000_000;
            let catalog = CATALOG;
            t.ctx.expertPrices = createExpertPrices({ config: t.config, getKey: async () => 'svc', now: () => clock,
                fetchImpl: async () => new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } }) });
            const u = t.network.addUser('price-stale');
            const screen = await t.get(`/experts/${ID}/install?version=1`, { as: u });
            assert.strictEqual(carried(screen.text), '0.015');
            catalog = RAISED;
            clock += 11 * 60_000;
            const r = await yes(u, { price: carried(screen.text) });
            assert.strictEqual(r.status, 409, 'a yes to a price already being replaced installs nothing');
            assert.ok(r.text.includes('The price is not the one you said yes to.') && priceBlock(r.text).includes('$0.029'));
            assert.deepStrictEqual(await installed(u), []);
            const again = await yes(u, { price: carried(r.text) });
            assert.strictEqual(again.status, 303);
            assert.deepStrictEqual(await installed(u), [1]);
        });

        await check('Exchange unreachable at the yes: never read as no price agreed; the screen says so, and a second yes installs', async () => {
            const x = exchange(CATALOG);
            x.fail(true);
            t.ctx.expertPrices = createExpertPrices({ config: t.config, getKey: async () => 'svc', fetchImpl: x.fetchImpl });
            const u = t.network.addUser('price-down');
            const r = await yes(u, { price: '0.015' });
            assert.strictEqual(r.status, 409, r.text.slice(0, 400));
            assert.ok(r.text.includes('The price could not be checked again just now.') && !r.text.includes('ex-price'));
            assert.strictEqual(carried(r.text), 'none');
            assert.deepStrictEqual(await installed(u), []);
            const again = await yes(u, { price: carried(r.text) });
            assert.strictEqual(again.status, 303);
            assert.deepStrictEqual(await installed(u), [1]);
        });

        await check('a retired version takes no new run: its install screen shows no price, as its page; the yes is shown the newest at its price', async () => {
            t.ctx.expertPrices = priceOn(CATALOG);
            await s.db.query("UPDATE agent_blueprint_versions SET state = 'retired' WHERE blueprint_id = $1 AND version = 1", [ID]);
            const u = t.network.addUser('price-retired');
            const page = await t.get(`/experts/${ID}?version=1`);
            assert.strictEqual(priceBlock(page.text), null, 'main: the page of a retired version shows no price');
            const screen = await t.get(`/experts/${ID}/install?version=1`, { as: u });
            assert.strictEqual(screen.status, 200);
            assert.strictEqual(priceBlock(screen.text), null, 'the install screen says the same as the page');
            assert.strictEqual(carried(screen.text), 'none');
            const r = await yes(u, { price: carried(screen.text) });
            assert.strictEqual(r.status, 409);
            assert.ok(r.text.includes('name="version" value="2"') && priceBlock(r.text).includes('Version 2 costs about $0.044 a run'));
            assert.strictEqual(carried(r.text), '0.044');
            assert.deepStrictEqual(await installed(u), []);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
