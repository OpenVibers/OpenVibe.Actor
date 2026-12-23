'use strict';
/**
 * More opt-in sources on the work fabric's held-for-review path (plan 124): comments from Community's
 * community.comment.created and notifications from Network's network.notification.created. Both are held for the
 * owner's review before any model, never launch work, keep their origin durably, and lose their text and link on
 * opt-out or after the review window. The fabric assessor's model call goes through OpenVibe.Exchange.
 */
const assert = require('node:assert/strict');
const { Engine, initial, FEED_REVIEW_RETENTION_MS } = require('../server/fabric/engine');
const { createFabric } = require('../server/fabric/service');
const { createFabricAdapters } = require('../server/fabric/adapters');
const { load: loadConfig } = require('../server/config');
const { createModels } = require('../server/runtime/models');
const sources = require('../server/fabric/sources');
const { gate } = require('../server/fabric/policy');
const contacts = require('../server/agents/contacts');
const { boot } = require('./helpers/boot');

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const THREAD = 'cth_0123456789abcdefghijkl';
const NOW = Date.parse('2026-12-22T11:00:00.000Z');
const COMMENT_URL = `https://openvibe.community/c/${THREAD}`;
const NOTIFICATION_URL = 'https://openvibe.network/notifications#notif_1';

function cfg(kind, scope) {
    return {
        sources: { src: { kind, enabled: true, self: 'agent', scopes: [scope], receive_all: [scope], owner_subject: A } },
        policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix requested defects', mode: 'auto' }],
            sources: { src: { allowed: [A], bots: [], admission: {} } }, budget: { usd: 5, tokens: 1000, wall_minutes: 10 } },
    };
}
const engineOf = (kind, scope) => { const e = new Engine(initial(), { now: NOW }); e.configure(cfg(kind, scope)); return e; };
const commentEvent = (id, extra = {}) => ({ event_id: `evt_${id}`, event_type: 'community.comment.created', occurred_at: '2026-12-22T10:59:00.000Z',
    payload: { comment_id: id, thread_access_id: THREAD, ref: { service: 'community', type: 'post', id: '42' }, author: { type: 'user', id: A }, visibility: 'public', url: COMMENT_URL, ...extra } });
const notificationEvent = (id, extra = {}, subject = A) => ({ event_id: `evt_${id}`, event_type: 'network.notification.created', occurred_at: '2026-12-22T10:59:00.000Z',
    subject: { type: 'user', id: subject }, payload: { notification_id: id, type: 'STREAM_LIVE', category: 'social', priority: 'normal', service: 'live',
        created_at: '2026-12-22T10:59:00.000Z', unread_count: 1, ...extra } });

(async () => {
    console.log('fabric review sources: comments, notifications and Exchange assessment');
    assert.ok(sources.TOPICS.includes('community.comment.created') && sources.TOPICS.includes('network.notification.created'));

    // ── comments ──
    {
        const e = engineOf('comments', 'comments:community');
        const [stored] = sources.receiveEvent(e, commentEvent(101));
        assert.strictEqual(stored.status, 'stored');
        const t = Object.values(e.s.triggers)[0];
        assert.equal(t.source_scope, 'comments:community'); assert.equal(t.actor.id, A); assert.equal(t.addresses_agent, 'none');
        assert.equal(t.read_pointer, COMMENT_URL); assert.equal(e.s.review_only[t.id], 'comments');
        assert.match(t.text, /comment on community post 42/);
        // Held before any assessor or router work, even with every lane and the master switch in auto.
        assert.equal(e.start({ thread: t.threads[0] }), null);
        assert.deepEqual(e.s.work, []);
        const d = e.s.decisions.at(-1), o = e.s.observe.at(-1);
        assert.equal(d.decision, 'ignore'); assert.equal(d.reason, 'review_required');
        assert.equal(o.review.source, 'comments'); assert.deepEqual(o.review.links, [COMMENT_URL]);
        assert.match(o.reason, /A comment waits for your review/); assert.equal(o.gate.decision, 'review');
        assert.equal(Object.keys(e.s.tickets).length, 0);
        assert.deepEqual(gate(t, e.s.policy, e.s.sources.src, true), { strength: 'inferred', basis: 'followup' });
        // Hidden, anonymous, wrong-service and other-event comments are not taken in.
        const bad = engineOf('comments', 'comments:community');
        assert.deepEqual([
            commentEvent(102, { visibility: 'hidden' }),
            commentEvent(103, { author: null }),
            commentEvent(104, { ref: { service: 'live', type: 'vod', id: '9' } }),
            { ...commentEvent(105), event_type: 'chat.message.created' },
        ].flatMap(ev => sources.receiveEvent(bad, ev)), []);
        assert.deepEqual(bad.s.triggers, {});
        // Opt-out drops text, link, Thread and observation copy; the audit row keeps its own source.
        const off = cfg('comments', 'comments:community'); off.sources.src.enabled = false;
        e.configure({ sources: off.sources });
        assert.deepEqual(e.s.triggers, {});
        assert(!JSON.stringify(e.s).includes('comment on community post 42'));
        assert(!JSON.stringify(e.s).includes(COMMENT_URL));
        const audit = e.s.observe.at(-1);
        assert.equal(audit.thread, null); assert.deepEqual(audit.trigger_ids, []);
        assert.deepEqual(audit.review, { source: 'comments', links: [], removed: 'source_turned_off', removed_at: new Date(NOW).toISOString() });
    }
    // ── notifications ──
    {
        const e = engineOf('notifications', 'notifications:social');
        const [stored] = sources.receiveEvent(e, notificationEvent('notif_1'));
        assert.strictEqual(stored.status, 'stored');
        const t = Object.values(e.s.triggers)[0];
        assert.equal(t.source_scope, 'notifications:social'); assert.equal(t.actor.id, A);
        assert.equal(t.read_pointer, NOTIFICATION_URL); assert.equal(e.s.review_only[t.id], 'notifications');
        assert.match(t.text, /STREAM_LIVE notification from live \(social\)/);
        assert.equal(e.start({ thread: t.threads[0] }), null);
        assert.deepEqual(e.s.work, []);
        const o = e.s.observe.at(-1);
        assert.equal(o.review.source, 'notifications'); assert.deepEqual(o.review.links, [NOTIFICATION_URL]);
        assert.match(o.reason, /A notification waits for your review/);
        // Another recipient, another category and a disabled source are not taken in.
        const other = engineOf('notifications', 'notifications:social');
        assert.deepEqual(sources.receiveEvent(other, notificationEvent('notif_2', {}, B)), []);
        assert.deepEqual(sources.receiveEvent(other, notificationEvent('notif_3', { category: 'system' })), []);
        assert.deepEqual(other.s.triggers, {});
        // The durable origin survives a Source id reuse (chat with the same scope name) and never launches.
        const e2 = engineOf('notifications', 'notifications:social');
        sources.receiveEvent(e2, notificationEvent('notif_4'));
        const t2 = Object.values(e2.s.triggers)[0];
        e2.configure({ sources: { src: { kind: 'chat', enabled: true, self: 'agent', scopes: ['notifications:social'], receive_all: ['notifications:social'], owner_subject: A } } });
        if (e2.s.triggers[t2.id]) { e2.start({ thread: t2.threads[0] }); }
        assert.equal(Object.keys(e2.s.tickets).length, 0);
        assert(!e2.s.work.some(w => ['assess', 'route', 'launch', 'input'].includes(w.kind)));
        // Retention: kept inside the window, removed at its end as a minimal audit row.
        const e3 = engineOf('notifications', 'notifications:social');
        sources.receiveEvent(e3, notificationEvent('notif_5'));
        const t3 = Object.values(e3.s.triggers)[0];
        e3.start({ thread: t3.threads[0] });
        e3.now += FEED_REVIEW_RETENTION_MS - 1; sources.tick(e3);
        assert(e3.s.triggers[t3.id]);
        e3.now += 1; sources.tick(e3);
        assert.deepEqual(e3.s.triggers, {});
        assert.equal(e3.s.observe.at(-1).review.source, 'notifications');
        assert.equal(e3.s.observe.at(-1).review.removed, 'expired');
    }
    // ── #894's newer Feed rules hold for comments and notifications too ──
    {
        // A comment the gate refuses (a person the owner did not list) is still a comment: its observe record carries
        // its own review kind, and opt-out leaves a "not admitted" audit row that says it was a comment.
        const e = engineOf('comments', 'comments:community');
        sources.receiveEvent(e, commentEvent(201, { author: { type: 'user', id: B } }));
        const t = Object.values(e.s.triggers)[0];
        assert.equal(e.start({ thread: t.threads[0] }), null);
        const refused = e.s.observe.at(-1);
        assert.equal(refused.gate.admitted, false);
        assert.deepEqual(refused.review, { source: 'comments', links: [] }, 'a refused comment is marked as a comment');
        const off = cfg('comments', 'comments:community'); off.sources.src.enabled = false;
        e.configure({ sources: off.sources });
        const audit = e.s.observe.at(-1);
        assert.equal(audit.gate.admitted, false); assert.equal(audit.review.source, 'comments');
        assert.match(audit.reason, /^A comment was removed unread/);
        // A review-only Source keeps no cursor: no comment or notification event id stays in the Source.
        const c = engineOf('comments', 'comments:community');
        sources.receiveEvent(c, commentEvent(202));
        assert.equal(Object.hasOwn(c.s.sources.src, 'cursor'), false, 'a Comments Source keeps no cursor');
        const n = engineOf('notifications', 'notifications:social');
        sources.receiveEvent(n, notificationEvent('notif_9'));
        assert.equal(Object.hasOwn(n.s.sources.src, 'cursor'), false, 'a Notifications Source keeps no cursor');
        assert(!JSON.stringify(n.s.sources).includes('notif_9'));
    }
    // ── service: owner stamping and event intake ──
    {
        const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' } });
        try {
            const s = t.ctx.s;
            await contacts.ensureVibe(s, t.config, `user:${A}`);
            const agent = (await contacts.list(s, t.config, `user:${A}`))[0].id;
            const f = createFabric({ s, enabled: true });
            const c = cfg('notifications', 'notifications:social'); delete c.sources.src.owner_subject;
            await f.command(`user:${A}`, agent, 'configure', c);
            assert.equal((await f.snapshot(`user:${A}`, agent)).state.sources.src.owner_subject, A, 'service stamps the signed-in owner');
            const out = await f.onEvent(notificationEvent('notif_6'));
            assert.deepEqual(out.map(r => r.status), ['stored']);
            // A cursor stored before review-only Sources kept none is not carried over by a later configure.
            await s.db.query(`UPDATE actor_work_fabric SET state = jsonb_set(state, '{sources,src,cursor}', '"evt_notif_old"'::jsonb) WHERE owner = $1 AND agent_id = $2`, [`user:${A}`, agent]);
            await f.command(`user:${A}`, agent, 'configure', cfg('notifications', 'notifications:social'));
            assert.equal(Object.hasOwn((await f.snapshot(`user:${A}`, agent)).state.sources.src, 'cursor'), false, 'configure carries no cursor over');
            await f.tick();
            const held = (await f.observe(`user:${A}`, agent)).find(o => o.review);
            assert.deepEqual(held.review, { source: 'notifications', links: ['https://openvibe.network/notifications#notif_6'] });
            // The owner's observe record and mirrored SQL row keep the source kind.
            const asObj = (v) => typeof v === 'string' ? JSON.parse(v) : v;
            const sql = await s.db.many("SELECT record FROM actor_fabric_observe WHERE owner = $1 AND jsonb_exists(record, 'review')", [`user:${A}`]);
            assert.equal(sql.length, 1); assert.equal(asObj(sql[0].record).review.source, 'notifications');
            // Turning it off trims the stored SQL copy too; no link stays behind.
            const off = cfg('notifications', 'notifications:social'); off.sources.src.enabled = false;
            await f.command(`user:${A}`, agent, 'configure', off);
            const gone = await s.db.many("SELECT record FROM actor_fabric_observe WHERE owner = $1 AND record->'review'->>'removed' = 'source_turned_off'", [`user:${A}`]);
            assert.equal(gone.length, 1); assert.deepEqual(asObj(gone[0].record).review.links, []);
            assert(!JSON.stringify(gone[0].record).includes('notif_6'));
        } finally { await t.close(); }
    }
    // ── assessment goes through Exchange ──
    {
        const seen = [];
        const fetchImpl = async (url, opts = {}) => {
            const u = String(url);
            if (u.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'svc-token', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
            seen.push({ url: u, headers: opts.headers, body: JSON.parse(opts.body || '{}') });
            const assessment = { decision: 'accept', scope: 'Fix the broken test', direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false,
                evidence: [{ trigger_id: 'trigger_a', quote: 'broken test' }] }, rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'A defect is named' }] };
            return new Response(JSON.stringify({ model: 'open/test', choices: [{ message: { role: 'assistant', content: JSON.stringify(assessment) }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 10 }, x_openvibe: { cost_usd: 0.0001, provider: 'deepseek' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        };
        const config = loadConfig({ NODE_ENV: 'production', OV_NETWORK_INTERNAL_URL: 'https://network.test', OV_OAUTH_CLIENT_SECRET: 'fixture-secret',
            ACTOR_EXCHANGE_URL: 'https://exchange.test', ACTOR_EXCHANGE_ROUTER: '0' });
        const models = createModels({ config, fetchImpl, log: { warn() {} } });
        const commands = [];
        const fabric = { enabled: true, async snapshot() { return { state: {} }; }, async command(owner, agent, name, args) { commands.push({ owner, agent, name, args }); return null; } };
        const a = createFabricAdapters({ s: {}, config, fabric, models, runAgent: async () => null });
        await a.handlers(`user:${A}`, 'agt_01JZ0000000000000000000AAA').assess({
            evaluation: { id: 'eval_1', primary: 'trigger_a' },
            triggers: [{ id: 'trigger_a', actor: { kind: 'person' }, text: 'The broken test fails' }],
            policy: { rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }] },
        });
        assert.equal(seen.length, 1); assert.equal(seen[0].url, 'https://exchange.test/v1/chat/completions');
        assert.equal(seen[0].headers.authorization, 'Bearer svc-token');
        assert.deepEqual(seen[0].body.on_behalf_of, { type: 'user', id: A }, 'the owner pays/owns the assessment');
        assert.equal(seen[0].body.model, 'openvibe/economy');
        const decide = commands.find(c => c.name === 'decide');
        assert.equal(decide.args.decision, 'accept'); assert.equal(decide.args.assessment.decision, 'accept');
        // The adapters ask any injected model layer for the Exchange route and owner subject as well.
        const asked = [];
        const fake = createFabricAdapters({ s: {}, config: {}, fabric, models: { chat: async (args) => { asked.push(args); return { text: '{}' }; } }, runAgent: async () => null });
        await fake.handlers(`user:${A}`, 'agt_01JZ0000000000000000000AAA').assess({ evaluation: { id: 'eval_2', primary: 'trigger_a' },
            triggers: [{ id: 'trigger_a', actor: { kind: 'person' }, text: 'Fix it' }], policy: { rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }] } });
        assert.equal(asked[0].via, 'exchange'); assert.equal(asked[0].subject, A); assert.equal(asked[0].tier, 'check');
    }
    console.log('fabric review sources: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
