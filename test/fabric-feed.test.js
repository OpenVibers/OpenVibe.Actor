'use strict';
/**
 * The Feed Source (plan new 124): a request posted on OpenVibe's Feed becomes a reviewable proposal for the owner and
 * never starts work on its own. Feed cards are feed.item@1; the Feed grants no authority, so even a lane in auto holds
 * a Feed request in observe, with the post's link to review.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { Engine, initial } = require('../server/fabric/engine');
const { createFabric } = require('../server/fabric/service');
const sources = require('../server/fabric/sources');
const contacts = require('../server/agents/contacts');

const A = 'usr_01JZ0000000000000000000AAA';
const card = (id, extra = {}) => ({ id: `f:community:post:${id}`, kind: 'post', url: `https://openvibe.community/p/${id}`, title: 'A dark mode toggle on the overlay page',
    text: 'Please add a dark mode toggle to the overlay page.', at: '2026-12-22T10:00:00.000Z', site: 'community', site_name: 'Community',
    actor: { name: 'Alex', avatar: null }, subject: A, media: null, counts: { likes: 0, comments: 0 }, ...extra });
const cfg = (since = '2026-12-22T09:00:00.000Z') => ({
    sources: { feed: { kind: 'feed', enabled: true, self: 'agent', scopes: ['feed:community'], receive_all: ['feed:community'], since } },
    policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Build requested features', mode: 'auto' }],
        sources: { feed: { allowed: [A], bots: [], admission: {} } }, budget: { usd: 5, tokens: 1000, wall_minutes: 10 } },
});
const engine = () => { const e = new Engine(initial(), { now: Date.parse('2026-12-22T11:00:00.000Z') }); e.configure(cfg()); return e; };
const feedEvent = (c) => ({ event_type: 'feed.item', event_id: c.id, occurred_at: c.at, payload: c });
const accept = (t) => ({ decision: 'accept', scope: 'Add a dark mode toggle to the overlay page', rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'Asks for a feature' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: [{ trigger_id: t.id, quote: 'dark mode toggle' }] } });

(async () => {
    await check('a Feed request is held for review even with every lane in auto: nothing launches, the post is linked', async () => {
        const e = engine();
        const [stored] = sources.receiveEvent(e, feedEvent(card('one')));
        assert.equal(stored.status, 'stored');
        const t = Object.values(e.s.triggers)[0];
        assert.equal(t.addresses_agent, 'none'); assert.equal(t.read_pointer, 'https://openvibe.community/p/one');
        const ev = e.start({ thread: t.threads[0] });
        assert.equal(ev.strength, 'inferred');
        const out = e.decide({ evaluation: ev.id, decision: 'accept', assessment: accept(t) });
        assert.equal(out.decision.decision, 'ignore'); assert.equal(out.decision.would_accept, true);
        assert.equal(out.ticket, undefined); assert(!e.s.work.some(w => w.kind === 'launch'));
        assert.equal(out.observe.mode, 'observe');
        assert.match(out.observe.reason, /waits for your review/);
        assert.deepEqual(out.observe.review, { source: 'feed', links: ['https://openvibe.community/p/one'] });
        assert.match(out.observe.would_do.summary, /Would have started work: Add a dark mode toggle/);
    });
    await check('the Feed grants no authority: a listed person\'s follow-up is still only inferred', async () => {
        const e = engine();
        sources.receiveEvent(e, feedEvent(card('two')));
        const t = Object.values(e.s.triggers)[0];
        const policy = require('../server/fabric/policy');
        assert.deepEqual(policy.gate(t, e.s.policy, e.s.sources.feed, true), { strength: 'inferred', basis: 'followup' });
    });
    await check('only public posts by a person, after the Source was set up, in a configured site are taken in', async () => {
        const e = engine();
        const out = [
            card('old', { at: '2026-12-22T08:00:00.000Z' }),
            card('followers', { visibility: 'followers' }),
            card('nobody', { subject: null, actor: null }),
            card('news', { kind: 'news' }),
            card('elsewhere', { site: 'live' }),
        ].flatMap(c => sources.receiveEvent(e, feedEvent(c)));
        assert.deepEqual(out, []); assert.equal(Object.keys(e.s.triggers).length, 0);
        // A Chat Source never takes a Feed card, and a Feed Source never takes a Chat message.
        assert.equal(sources.plugins.feed({ event_type: 'chat.message.created', payload: { message_id: 1, text: 'x' } }, e.s.sources.feed), null);
    });

    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' } });
    try {
        const s = t.ctx.s;
        await contacts.ensureVibe(s, t.config, `user:${A}`);
        const agent = (await contacts.list(s, t.config, `user:${A}`))[0].id;
        let reads = 0;
        const feedNow = [card('new', { at: new Date(Date.now() + 60_000).toISOString() }), { id: 'not-a-card' }];
        const f = createFabric({ s, enabled: true, readFeed: async () => { reads++; return feedNow; } });
        await check('the public Feed is not read while no owner has a Feed Source on', async () => {
            assert.deepEqual(await f.pullFeed(), []); assert.equal(reads, 0);
            assert.deepEqual(await createFabric({ s, readFeed: async () => { reads++; return feedNow; } }).pullFeed(), []); assert.equal(reads, 0);
        });
        await check('with a Feed Source on, a new Feed post is stored once for its owner; an invalid card is skipped', async () => {
            const c = cfg(); delete c.sources.feed.since;
            await f.command(`user:${A}`, agent, 'configure', c);
            const snap0 = await f.snapshot(`user:${A}`, agent);
            assert(snap0.state.sources.feed.since, 'the Source remembers when it was turned on');
            assert.equal(snap0.state.sources.feed.owner_subject, A);
            const first = await f.pullFeed(); assert.equal(reads, 1);
            assert.deepEqual(first.map(r => r.status), ['stored']);
            assert.deepEqual((await f.pullFeed()).map(r => r.status), ['duplicate']);
            const snap = await f.snapshot(`user:${A}`, agent);
            const triggers = Object.values(snap.state.triggers);
            assert.equal(triggers.length, 1); assert.equal(triggers[0].actor.id, A); assert.match(triggers[0].text, /dark mode toggle/);
        });
    } finally { await t.close(); }
    done();
})().catch(err => { console.error(err); process.exit(1); });
