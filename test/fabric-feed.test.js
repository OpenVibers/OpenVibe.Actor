'use strict';
/**
 * The Feed Source (plan new 124): a request posted on OpenVibe's Feed becomes a reviewable proposal for the owner and
 * never starts work on its own. Feed cards are feed.item@1; the Feed grants no authority, so even a lane in auto holds
 * a Feed request for the owner's review, with the post's link, before any model reads it. Feed text is kept only while
 * the owner takes that site in, and a post from a time the Source was off is never taken in.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { Engine, initial } = require('../server/fabric/engine');
const { createFabric } = require('../server/fabric/service');
const { createFabricAdapters } = require('../server/fabric/adapters');
const { createFeedReader } = require('../server/fabric/feed-read');
const sources = require('../server/fabric/sources');
const contacts = require('../server/agents/contacts');

const A = 'usr_01JZ0000000000000000000AAA';
const card = (id, extra = {}) => ({ id: `f:community:post:${id}`, kind: 'post', url: `https://openvibe.community/p/${id}`, title: 'A dark mode toggle on the overlay page',
    text: 'Please add a dark mode toggle to the overlay page.', at: '2026-12-22T10:00:00.000Z', site: 'community', site_name: 'Community',
    actor: { name: 'Alex', avatar: null }, subject: A, media: null, counts: { likes: 0, comments: 0 }, ...extra });
const cfg = (since = { 'feed:community': '2026-12-22T09:00:00.000Z' }) => ({
    sources: { feed: { kind: 'feed', enabled: true, self: 'agent', scopes: ['feed:community'], receive_all: ['feed:community'], since } },
    policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Build requested features', mode: 'auto' }],
        sources: { feed: { allowed: [A], bots: [], admission: {} } }, budget: { usd: 5, tokens: 1000, wall_minutes: 10 } },
});
const engine = () => { const e = new Engine(initial(), { now: Date.parse('2026-12-22T11:00:00.000Z') }); e.configure(cfg()); return e; };
const feedEvent = (c) => ({ event_type: 'feed.item', event_id: c.id, occurred_at: c.at, payload: c });
const accept = (t) => ({ decision: 'accept', scope: 'Add a dark mode toggle to the overlay page', rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'Asks for a feature' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: [{ trigger_id: t.id, quote: 'dark mode toggle' }] } });

(async () => {
    await check('a Feed request waits for the owner before any model reads it, even with every lane in auto', async () => {
        const e = engine();
        const [stored] = sources.receiveEvent(e, feedEvent(card('one')));
        assert.equal(stored.status, 'stored');
        const t = Object.values(e.s.triggers)[0];
        assert.equal(t.addresses_agent, 'none'); assert.equal(t.read_pointer, 'https://openvibe.community/p/one');
        assert.equal(e.s.review_only[t.id], 'feed', 'the origin is kept with the Trigger');
        // No evaluation goes to the assessor or the router: the request is held at once.
        assert.equal(e.start({ thread: t.threads[0] }), null);
        assert.deepEqual(e.s.work, [], 'no assess, route or launch work');
        const d = e.s.decisions.at(-1);
        assert.equal(d.decision, 'ignore'); assert.equal(d.reason, 'review_required'); assert.deepEqual(d.trigger_ids, [t.id]);
        const o = e.s.observe.at(-1);
        assert.equal(o.mode, 'observe'); assert.equal(o.would_accept, false); assert.equal(o.scope, null);
        assert.equal(o.gate.decision, 'review'); assert.equal(o.would_do.action, 'review');
        assert.match(o.reason, /waits for your review/); assert.match(o.reason, /no model has read it/);
        assert.deepEqual(o.review, { source: 'feed', links: ['https://openvibe.community/p/one'] });
        assert.equal(Object.keys(e.s.tickets).length, 0);
    });
    await check('work that would hand a Feed request to a model is never handed out, and an assessment cannot decide it', async () => {
        const e = engine();
        sources.receiveEvent(e, feedEvent(card('legacy')));
        const t = Object.values(e.s.triggers)[0], thread = t.threads[0];
        // An evaluation and assess work as a store written before the hold would have them.
        const evaluation = { id: 'eval_old', ids: [t.id], primary: t.id, strength: 'inferred', basis: 'table', policy_version: e.s.policy.version, attempts: 0 };
        e.thread(thread).pending = []; e.thread(thread).evaluation = { ...evaluation };
        e.enqueue('assess', 'candidate:eval_old', { evaluation, triggers: [t], tickets: [], policy: e.s.policy, handbacks: [] }, `router:${thread}`);
        assert.equal(e.claim({ kinds: ['assess', 'route'] }), null, 'the assessor never gets the Feed text');
        assert.equal(e.s.work[0].state, 'dropped'); assert.equal(e.s.work[0].reason, 'review_required');
        assert.equal(e.s.decisions.at(-1).reason, 'review_required'); assert.match(e.s.observe.at(-1).reason, /waits for your review/);
        // The same evaluation decided with an accepting assessment is held too.
        const e2 = engine();
        sources.receiveEvent(e2, feedEvent(card('legacy')));
        e2.thread(thread).pending = []; e2.thread(thread).evaluation = { ...evaluation };
        const out = e2.decide({ evaluation: 'eval_old', decision: 'accept', assessment: accept(t) });
        assert.equal(out.decision.decision, 'ignore'); assert.equal(out.decision.reason, 'review_required');
        assert.equal(out.ticket, undefined); assert(!e2.s.work.some(w => w.kind === 'launch'));
    });
    await check('the Feed origin is durable: changing the Source never turns a Feed request into work', async () => {
        const e = engine();
        sources.receiveEvent(e, feedEvent(card('durable')));
        const t = Object.values(e.s.triggers)[0], thread = t.threads[0];
        const ev = e.start({ thread });
        // The owner reuses the Source id for Chat with the same scope name, every lane still in auto.
        e.configure({ sources: { feed: { kind: 'chat', enabled: true, self: 'agent', scopes: ['feed:community'], receive_all: ['feed:community'] } } });
        if (ev) { try { e.decide({ evaluation: ev.id, decision: 'accept', assessment: accept(t) }); } catch { /* not current */ } }
        e.start({ thread });
        assert.equal(Object.keys(e.s.tickets).length, 0, 'no Ticket');
        assert(!e.s.work.some(w => ['launch', 'assess', 'route', 'input'].includes(w.kind)), 'no work');
        // A Feed Trigger never reaches running work either: it is not passed to a Ticket that listens on its Thread.
        const e3 = engine();
        const later = card('later');
        const [thread3] = sources.translate(feedEvent(later), 'feed', e3.s.sources.feed, e3.now).threads;
        e3.s.tickets.ticket_x = { id: 'ticket_x', trigger_id: 'trigger_x', state: 'open', stage: 'working', threads: [thread3], mandate: {} };
        e3.s.meta.ticket_x = { owned: [], handbacks: [], read: [], reports: [], tasks: [] };
        e3.thread(thread3).subscriptions.ticket_x = 'source';
        assert.equal(sources.receiveEvent(e3, feedEvent(later))[0].status, 'stored');
        assert(!e3.s.work.some(w => w.kind === 'input'), 'a Feed post is never input to a worker');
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
        // A site the owner did not take in (not in receive_all), or one without a start time, keeps nothing.
        const c = cfg(); c.sources.feed.receive_all = [];
        const off = new Engine(initial(), { now: Date.parse('2026-12-22T11:00:00.000Z') }); off.configure(c);
        assert.deepEqual(sources.receiveEvent(off, feedEvent(card('unread'))), []);
        const none = new Engine(initial(), { now: Date.parse('2026-12-22T11:00:00.000Z') }); none.configure(cfg({}));
        assert.deepEqual(sources.receiveEvent(none, feedEvent(card('unread'))), []);
        // A Chat Source never takes a Feed card, and a Feed Source never takes a Chat message.
        assert.equal(sources.plugins.feed({ event_type: 'chat.message.created', payload: { message_id: 1, text: 'x' } }, e.s.sources.feed), null);
    });

    await check('Feed text is kept only while the owner takes the site in', async () => {
        for (const change of [
            (c) => { c.sources.feed.enabled = false; },
            (c) => { c.sources.feed.receive_all = []; },
            (c) => { c.sources.feed.scopes = ['feed:live']; c.sources.feed.receive_all = ['feed:live']; },
            (c) => { delete c.sources.feed; },
        ]) {
            const e = engine();
            sources.receiveEvent(e, feedEvent(card('kept')));
            assert.equal(Object.keys(e.s.triggers).length, 1);
            const c = cfg(); change(c);
            e.configure({ sources: c.sources });
            assert.deepEqual(e.s.triggers, {}, 'the Feed text is gone'); assert.deepEqual(e.s.review_only, {});
            assert(!JSON.stringify(e.s).includes('dark mode toggle'), 'no copy of the text is left in the aggregate');
            assert(Object.values(e.s.threads).every(th => !th.pending.length && !(th.triggers || []).length));
        }
    });
    await check('each Feed site starts taking posts when the owner turns it on, and starts again after it was off', async () => {
        const T = (m) => `2026-12-22T1${m}:00:00.000Z`;
        const on = { kind: 'feed', enabled: true, scopes: ['feed:community', 'feed:live'], receive_all: ['feed:community'] };
        assert.deepEqual(sources.feedSince(undefined, on, T(0)), { 'feed:community': T(0) });
        assert.deepEqual(sources.feedSince({ ...on, since: { 'feed:community': T(0) } }, on, T(1)), { 'feed:community': T(0) }, 'kept on: kept');
        assert.deepEqual(sources.feedSince({ ...on, enabled: false, since: {} }, on, T(2)), { 'feed:community': T(2) }, 'back on: now');
        assert.deepEqual(sources.feedSince({ ...on, since: { 'feed:community': T(0) } }, { ...on, enabled: false }, T(3)), {}, 'off: none');
        assert.deepEqual(sources.feedSince({ ...on, since: { 'feed:community': T(0) } }, { ...on, receive_all: ['feed:community', 'feed:live'] }, T(4)),
            { 'feed:community': T(0), 'feed:live': T(4) }, 'a site newly taken in starts now');
        assert.deepEqual(sources.feedSince({ ...on, kind: 'chat', since: { 'feed:community': T(0) } }, on, T(5)), { 'feed:community': T(5) });
    });
    await check('the Feed read goes only to the configured Network, on a fixed path, with no credentials and no redirect', async () => {
        const seen = [];
        const items = Array.from({ length: 70 }, (_, i) => card(`n${i}`));
        const ok = (body) => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(body) });
        const read = createFeedReader({ networkUrl: 'http://127.0.0.1:4000/', fetchImpl: async (url, init) => { seen.push({ url, init }); return ok({ items }); } });
        const got = await read();
        assert.equal(got.length, 50, 'at most 50 cards');
        assert.equal(seen[0].url, 'http://127.0.0.1:4000/api/v1/feed?kind=post&limit=50');
        assert.equal(seen[0].init.method, 'GET'); assert.equal(seen[0].init.redirect, 'error'); assert.equal(seen[0].init.credentials, 'omit');
        assert.deepEqual(Object.keys(seen[0].init.headers), ['Accept'], 'no Authorization, no cookie');
        await assert.rejects(createFeedReader({ networkUrl: 'http://127.0.0.1:4000', fetchImpl: async () => ({ ok: false, status: 503 }) })(), /503/);
        await assert.rejects(createFeedReader({ networkUrl: 'http://127.0.0.1:4000', fetchImpl: async () => ({ ok: true, status: 200, headers: new Map([['content-length', String(2 * 1024 * 1024)]]), text: async () => '{}' }) })(), /too much/);
        await assert.rejects(createFeedReader({ networkUrl: 'http://127.0.0.1:4000', fetchImpl: async () => ok({ items, pad: 'x'.repeat(1024 * 1024) }) })(), /too much/);
        for (const bad of ['http://u:p@127.0.0.1:4000', 'http://127.0.0.1:4000/?next=x', 'file:///etc', '']) {
            let called = false;
            await assert.rejects(createFeedReader({ networkUrl: bad, fetchImpl: async () => { called = true; return ok({ items }); } })());
            assert.equal(called, false, `nothing requested for ${bad || 'no base'}`);
        }
        assert.deepEqual(await createFeedReader({ networkUrl: 'http://127.0.0.1:4000', fetchImpl: async () => ok({ nope: 1 }) })(), []);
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
            assert.equal(snap.state.review_only[triggers[0].id], 'feed', 'the Feed origin is stored with the aggregate');
        });
        await check('the fabric\'s own workers never send a Feed request to a model', async () => {
            let modelCalls = 0;
            const adapters = createFabricAdapters({ s, config: t.config, fabric: f, log: { warn() {}, log() {}, error() {} },
                models: { chat: async () => { modelCalls++; return { text: '{}' }; } } });
            await f.tick();
            for (let i = 0; i < 5 && await adapters.drainAll(); i++) { /* drain what the tick queued */ }
            assert.equal(modelCalls, 0, 'no model read the Feed post');
            const snap = await f.snapshot(`user:${A}`, agent);
            assert.equal(Object.keys(snap.state.tickets).length, 0);
            const held = (await f.observe(`user:${A}`, agent)).find(o => o.review);
            assert(held, 'the owner has the request to review');
            assert.deepEqual(held.review.links, [feedNow[0].url]);
        });
        await check('turning the Feed Source off drops the Feed text, and nothing posted while it was off is taken in later', async () => {
            let clock = Date.parse('2027-01-05T10:00:00.000Z');
            const timed = { ...s, now: () => clock, iso: () => new Date(clock).toISOString() };
            const g = createFabric({ s: timed, enabled: true, readFeed: async () => [] });
            const owner = `user:${A}`;
            const c = cfg(); delete c.sources.feed.since;
            // Off first (the check above left it on), then on at 10:00.
            await g.command(owner, agent, 'configure', { sources: { feed: { ...c.sources.feed, enabled: false } } });
            await g.command(owner, agent, 'configure', c);
            assert.deepEqual((await g.snapshot(owner, agent)).state.sources.feed.since, { 'feed:community': '2027-01-05T10:00:00.000Z' });
            assert.deepEqual((await g.onFeedItems([card('on', { at: '2027-01-05T10:30:00.000Z' })])).map(r => r.status), ['stored']);
            clock = Date.parse('2027-01-05T11:00:00.000Z');
            await g.command(owner, agent, 'configure', { sources: { feed: { ...c.sources.feed, enabled: false } } });
            let snap = await g.snapshot(owner, agent);
            assert(!Object.values(snap.state.triggers).some(x => x.source === 'feed'), 'the Feed text went with the opt-in');
            assert.deepEqual(snap.state.review_only, {});
            assert.deepEqual(snap.state.sources.feed.since, {});
            clock = Date.parse('2027-01-05T13:00:00.000Z');
            await g.command(owner, agent, 'configure', c);
            assert.deepEqual((await g.snapshot(owner, agent)).state.sources.feed.since, { 'feed:community': '2027-01-05T13:00:00.000Z' });
            const out = await g.onFeedItems([card('while-off', { at: '2027-01-05T12:00:00.000Z' }), card('after', { at: '2027-01-05T13:30:00.000Z' })]);
            assert.deepEqual(out.map(r => r.status), ['stored']);
            snap = await g.snapshot(owner, agent);
            assert.deepEqual(Object.values(snap.state.triggers).filter(x => x.source === 'feed').map(x => x.read_pointer), ['https://openvibe.community/p/after']);
        });
    } finally { await t.close(); }
    done();
})().catch(err => { console.error(err); process.exit(1); });
