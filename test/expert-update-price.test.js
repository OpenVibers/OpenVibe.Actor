'use strict';
/**
 * Taking an installed Expert's update at its price (plan 254): /me/agents/:id/update shows the version that waits, what
 * is new in what it may do, and that version's price a run; the yes holds to that version and that price, both read
 * again right before the move. POST /api/v1/agents/:id/install/update holds the API's yes the same way, to the
 * pending_price GET /api/v1/agents/:id/install gives. A version published while the yes was read still waits after it.
 * Off by default (ACTOR_EXPERT_PRICES), nothing is priced and a yes carries no price.
 *   node test/expert-update-price.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const { createExpertPrices } = require('../server/agents/expert-price');

const ID = 'bp_stream_producer';
const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const offer = (inUsd, outUsd) => ({ status: 'up', price: { in: inUsd, out: outUsd, per: '1M tokens', currency: 'USD' } });
const model = (slug, name, caps, o) => ({ slug, name, family: 'Acme', kind: 'chat', context: 128000, capabilities: caps, offers: [o] });
// Version 1 runs on Cheap One ($0.015 a run shown); version 2 needs vision, so Eyes ($0.0432, shown $0.044).
const CATALOG = { models: [model('acme/cheap', 'Cheap One', { tools: true }, offer(1, 2)), model('acme/eyes', 'Eyes', { tools: true, vision: true }, offer(3, 6))] };
// Exchange doubled Eyes: $0.0864 a run, shown $0.087.
const RAISED = { models: [CATALOG.models[0], model('acme/eyes', 'Eyes', { tools: true, vision: true }, offer(6, 12))] };
const CLIPS = 'hands:ov:media.clip.create';

const reply = (catalog) => new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } });
const priceOn = (catalog) => createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'svc', fetchImpl: async () => reply(catalog) });
const down = () => createExpertPrices({ config: { ai: { exchangeUrl: 'https://api.exchange.test' } }, getKey: async () => 'svc',
    fetchImpl: async () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }) });
const priceBlock = (text) => (/<p class="ex-check ex-price">[\s\S]*?<\/p>/.exec(text) || [null])[0];
const carried = (text) => (/name="price" value="([^"]*)"/.exec(text) || [])[1];
const pinnedTo = (text) => (/name="version" value="([^"]*)"/.exec(text) || [])[1];

(async () => {
    const t = await boot();
    const s = t.ctx.s;
    try {
        // Every agent is installed at version 1 before version 2 is published, so each has version 2 waiting.
        const people = {};
        for (const name of ['off', 'read', 'rose', 'twice', 'down', 'downapi', 'api', 'newer', 'older']) {
            const u = t.network.addUser(`upd-${name}`);
            const keys = (await blueprints.asks(s, `user:${u.subject}`, ID, { version: 1 })).asks.map((a) => a.key);
            const out = await blueprints.install(s, t.config, `user:${u.subject}`, ID, { version: 1, inputs: { channel: name }, agreed: keys });
            people[name] = { u, agent: out.agent.id, owner: `user:${u.subject}` };
        }
        const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
        const v2 = { ...v1, brain: { ...v1.brain, caps: ['vision'] }, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } };
        await blueprints.saveDraft(s, 'service:actor', ID, v2);
        assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);
        const version = async (p) => {
            const inst = await blueprints.installOf(s, p.owner, p.agent);
            return [Number(inst.version), inst.pending == null ? null : Number(inst.pending)];
        };
        const screen = (p) => t.get(`/me/agents/${p.agent}/update`, { as: p.u });
        const yes = (p, form) => t.get(`/me/agents/${p.agent}/update`, { as: p.u, method: 'POST', headers: SAME, form: { version: '2', agreed: 'all', ...form } });

        await check('switched off (the default): the update screen shows what is new and no price, and the yes moves it', async () => {
            assert.strictEqual(t.ctx.expertPrices, null);
            const p = people.off;
            const trust = await t.get(`/me/agents/${p.agent}?tab=trust`, { as: p.u });
            assert.ok(trust.text.includes(`<a href="/me/agents/${p.agent}/update">See what is new and its price</a>`), 'the waiting line opens the screen');
            const api = (await t.get(`/api/v1/agents/${p.agent}/install`, { as: p.u })).json();
            assert.deepStrictEqual([api.pending_price, api.pending_price_status], [null, 'off'], 'off is said as off, not as a price that could not be read');
            const r = await screen(p);
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.ok(r.text.includes('Version 1 to version 2') && r.text.includes('<b>New:</b> Makes clips of your stream'), 'the new ask is said as new');
            assert.ok(!r.text.includes('ex-price') && r.text.includes('Take version 2 and let it do only what is listed above</span>'));
            assert.deepStrictEqual([pinnedTo(r.text), carried(r.text)], ['2', 'none']);
            const moved = await yes(p, { price: carried(r.text) });
            assert.strictEqual(moved.status, 303, moved.text.slice(0, 300));
            assert.deepStrictEqual(await version(p), [2, null]);
            const after = await screen(p);
            assert.ok(after.text.includes('No update waits'), 'nothing waits once taken');
        });

        await check('on: the screen shows the price of the version that waits, not of the one it runs, beside what it may do', async () => {
            t.ctx.expertPrices = priceOn(CATALOG);
            const r = await screen(people.read);
            assert.strictEqual(r.status, 200);
            assert.ok(priceBlock(r.text).includes('Version 2 costs about $0.044 a run'), priceBlock(r.text));
            const page = await t.get(`/experts/${ID}?version=2`);
            assert.strictEqual(priceBlock(r.text), priceBlock(page.text), 'word for word the price on version 2\'s page');
            assert.strictEqual(carried(r.text), '0.044');
            assert.ok(r.text.includes('Take version 2 and let it do only what is listed above, at the price shown</span>'));
            const moved = await yes(people.read, { price: carried(r.text) });
            assert.strictEqual(moved.status, 303);
            assert.deepStrictEqual(await version(people.read), [2, null]);
        });

        await check('the price rose between the screen and the yes: nothing moves, the screen again with the new price', async () => {
            const p = people.rose;
            const before = await s.db.one('SELECT instructions FROM actor_agents WHERE id = $1', [p.agent]);
            t.ctx.expertPrices = priceOn(CATALOG);
            const seen = await screen(p);
            t.ctx.expertPrices = priceOn(RAISED);
            const r = await yes(p, { price: carried(seen.text) });
            assert.strictEqual(r.status, 409, r.text.slice(0, 300));
            assert.ok(r.text.includes('The price is not the one you said yes to.') && priceBlock(r.text).includes('$0.087'));
            assert.strictEqual(carried(r.text), '0.087');
            assert.deepStrictEqual(await version(p), [1, 2], 'still version 1, version 2 still waits');
            assert.deepStrictEqual(await s.db.one('SELECT instructions FROM actor_agents WHERE id = $1', [p.agent]), before, 'nothing of version 2 applied');
            const noPrice = await yes(p, {});
            assert.strictEqual(noPrice.status, 409, 'a yes that names no price is no yes to a price');
            assert.strictEqual((await yes(p, { price: carried(r.text) })).status, 303, 'a yes to the new price moves it');
            assert.deepStrictEqual(await version(p), [2, null]);
        });

        await check('the same yes sent twice moves it once and lands on the agent both times', async () => {
            t.ctx.expertPrices = priceOn(CATALOG);
            const p = people.twice;
            const [a, b] = await Promise.all([yes(p, { price: '0.044' }), yes(p, { price: '0.044' })]);
            assert.deepStrictEqual([a.status, b.status], [303, 303]);
            assert.strictEqual(a.headers.get('location'), `/me/agents/${p.agent}?tab=trust#expert`);
            assert.deepStrictEqual(await version(p), [2, null]);
        });

        await check('down-before-screen: Exchange down at the screen and at the yes: no quote, no yes taken; recovered, the price is shown first', async () => {
            const p = people.down;
            t.ctx.expertPrices = down();
            const r = await screen(p);
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.ok(!r.text.includes('ex-price') && r.text.includes('could not be read just now, so it cannot be taken yet'), 'the screen says no price was read');
            assert.ok(!r.text.includes('<span>Update</span></button>') && r.text.includes('Check the price again'), 'no Update to press without a price');
            assert.strictEqual(carried(r.text), 'unread', 'never carried as no price');
            const refused = await yes(p, { price: carried(r.text) });
            assert.strictEqual(refused.status, 409, refused.text.slice(0, 300));
            assert.ok(refused.text.includes('The price could not be checked just now, so nothing was moved.'));
            for (const price of ['none', '0.044']) assert.strictEqual((await yes(p, { price })).status, 409, `a yes carrying ${price} while no price is read`);
            assert.deepStrictEqual(await version(p), [1, 2], 'still version 1, version 2 still waits');
            // Exchange back: the yes from the failed screen is shown $0.044 before anything moves.
            t.ctx.expertPrices = priceOn(CATALOG);
            const shown = await yes(p, { price: carried(r.text) });
            assert.strictEqual(shown.status, 409, shown.text.slice(0, 300));
            assert.ok(shown.text.includes('The price is not the one you said yes to.') && priceBlock(shown.text).includes('$0.044'));
            assert.deepStrictEqual(await version(p), [1, 2]);
            assert.strictEqual(carried(shown.text), '0.044');
            assert.strictEqual((await yes(p, { price: carried(shown.text) })).status, 303, 'a yes to the price shown moves it');
            assert.deepStrictEqual(await version(p), [2, null]);
        });

        await check('down-before-screen, API: pending_price_status unavailable, and no yes moves it until a price is read', async () => {
            const p = people.downapi;
            const call = (method, path, json) => t.get(path, { as: p.u, method, json, headers: SAME });
            t.ctx.expertPrices = down();
            const got = (await call('GET', `/api/v1/agents/${p.agent}/install`)).json();
            assert.deepStrictEqual([got.pending_price, got.pending_price_status], [null, 'unavailable']);
            for (const body of [{ agreed: [CLIPS], price: got.pending_price }, { agreed: [CLIPS] }]) {
                const r = await call('POST', `/api/v1/agents/${p.agent}/install/update`, body);
                assert.strictEqual(r.status, 409, r.text);
                assert.deepStrictEqual([r.json().code, r.json().price], ['actor.blueprint.price_unavailable', null]);
            }
            assert.deepStrictEqual(await version(p), [1, 2], 'null carried against null read moves nothing');
            t.ctx.expertPrices = priceOn(CATALOG);
            const stale = await call('POST', `/api/v1/agents/${p.agent}/install/update`, { agreed: [CLIPS], price: null });
            assert.deepStrictEqual([stale.status, stale.json().code, stale.json().price.shown], [409, 'actor.blueprint.price_changed', '$0.044']);
            const again = (await call('GET', `/api/v1/agents/${p.agent}/install`)).json();
            assert.strictEqual(again.pending_price_status, 'priced');
            const ok = await call('POST', `/api/v1/agents/${p.agent}/install/update`, { agreed: [CLIPS], price: again.pending_price });
            assert.strictEqual(ok.status, 200, ok.text);
            assert.deepStrictEqual(await version(p), [2, null]);
        });

        await check('API: GET gives the waiting version\'s price; the yes must carry it, read again before the move', async () => {
            const p = people.api;
            const call = (method, path, json) => t.get(path, { as: p.u, method, json, headers: SAME });
            t.ctx.expertPrices = priceOn(CATALOG);
            const got = (await call('GET', `/api/v1/agents/${p.agent}/install`)).json();
            assert.strictEqual(got.pending, `${ID}@2`);
            assert.deepStrictEqual([got.pending_price.version, got.pending_price.shown, got.pending_price.model], [2, '$0.044', 'Eyes']);
            const bare = await call('POST', `/api/v1/agents/${p.agent}/install/update`, { agreed: [CLIPS] });
            assert.strictEqual(bare.status, 409, 'no price carried while one is known: nothing moves');
            assert.strictEqual(bare.json().code, 'actor.blueprint.price_changed');
            assert.strictEqual(bare.json().price.shown, '$0.044', bare.text);
            const wrong = await call('POST', `/api/v1/agents/${p.agent}/install/update`, { agreed: [CLIPS], price: { ...got.pending_price, version: 1 } });
            assert.strictEqual(wrong.status, 409, 'a price of another version is no yes to this one');
            t.ctx.expertPrices = priceOn(RAISED);
            const stale = await call('POST', `/api/v1/agents/${p.agent}/install/update`, { agreed: [CLIPS], price: got.pending_price });
            assert.strictEqual(stale.status, 409);
            assert.match(stale.json().detail, /Version 2 costs about \$0\.087 a run now/);
            assert.deepStrictEqual(await version(p), [1, 2], 'nothing moved on a refused yes');
            const ok = await call('POST', `/api/v1/agents/${p.agent}/install/update`, { agreed: [CLIPS], price: stale.json().price });
            assert.strictEqual(ok.status, 200, ok.text);
            assert.deepStrictEqual([ok.json().blueprint, ok.json().pending], [`${ID}@2`, null]);
        });

        await check('a newer version published after the screen: the yes to version 2 is shown version 3, nothing moves', async () => {
            t.ctx.expertPrices = priceOn(CATALOG);
            const p = people.newer;
            const seen = await screen(p);
            assert.strictEqual(pinnedTo(seen.text), '2');
            await blueprints.saveDraft(s, 'service:actor', ID, { ...v2, summary: `${v2.summary} Now with notes.` });
            assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 3);
            const r = await yes(p, { price: carried(seen.text) });
            assert.strictEqual(r.status, 409, r.text.slice(0, 300));
            assert.ok(r.text.includes('Version 3 waits now.') && pinnedTo(r.text) === '3');
            assert.deepStrictEqual(await version(p), [1, 3]);
        });

        await check('a yes to an older version than the newest leaves the newest waiting, never forgotten', async () => {
            const p = people.older;
            assert.deepStrictEqual(await version(p), [1, 3]);
            const price = (await t.get(`/api/v1/agents/${p.agent}/install`, { as: p.u })).json().pending_price;
            assert.strictEqual(price.version, 3);
            const v2price = { ...price, version: 2 };
            const ok = await t.get(`/api/v1/agents/${p.agent}/install/update`, { as: p.u, method: 'POST', headers: SAME, json: { version: 2, agreed: [CLIPS], price: v2price } });
            assert.strictEqual(ok.status, 200, ok.text);
            assert.deepStrictEqual([ok.json().blueprint, ok.json().pending], [`${ID}@2`, `${ID}@3`], 'version 3 still waits for its own yes');
            assert.strictEqual(pinnedTo((await screen(p)).text), '3');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
