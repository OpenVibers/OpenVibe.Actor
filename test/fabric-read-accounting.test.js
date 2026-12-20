'use strict';
/**
 * S6 session-level read accounting on a real (PGlite) database: when a worker reads the
 * input it owns, the read is mirrored to actor_fabric_reads in the same transaction, and
 * GET /:agent/read-accounting reports per-Ticket read events and messages read. Reading
 * the same input twice records only the newly read messages; another person's agent
 * answers 404.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const policy = () => ({
    mode: 'observe', rules: [{ id: 'fix', enabled: true, instruction: 'Fix requested defects' }],
    sources: { chat: { allowed: [A], bots: [], admission: { global: { unlisted_unaddressed: 'inferred' } } } },
    budget: { usd: 1, tokens: 1000, wall_minutes: 10 },
});
const event = (id, text) => ({ event_id: `ev${id}`, event_type: 'chat.message.created', payload: { message_id: id, user_subject: A, text, room: { type: 'global' } } });

(async () => {
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' } });
    try {
        const alice = t.network.addUser('alice'); alice.subject = A;
        const bob = t.network.addUser('bob'); bob.subject = B;
        const vibe = await contacts.ensureVibe(t.ctx.s, t.config, `user:${A}`);
        const owner = `user:${A}`, agent = vibe.id, fabric = t.ctx.fabric;
        let ticketId = null, triggerId = null;

        await check('setup: an accepted ticket owns its trigger (lane promoted to auto)', async () => {
            await fabric.command(owner, agent, 'configure', {
                sources: { chat: { kind: 'chat', enabled: true, self: 'agent_actor', scopes: ['global'], receive_all: ['global'] } },
                policy: policy(),
            });
            await fabric.command(owner, agent, 'promote', { lane: 'fix' });
            await fabric.onEvent(event(1, 'The broken test fails'));
            await fabric.tick();
            const state = (await fabric.snapshot(owner, agent)).state;
            const thread = Object.keys(state.threads).find((key) => state.threads[key].evaluation);
            triggerId = state.threads[thread].evaluation.primary;
            const assessment = {
                decision: 'accept', scope: 'Fix the broken test',
                direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: [{ trigger_id: triggerId, quote: 'broken test' }] },
                rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'Names a broken test' }],
            };
            const out = await fabric.command(owner, agent, 'decide', { evaluation: state.threads[thread].evaluation.id, decision: 'accept', assessment });
            assert.equal(out.decision.decision, 'accept');
            ticketId = out.ticket.id;
            assert.ok(ticketId);
            // Ownership lands with the next input on the subscribed thread.
            await fabric.onEvent({ ...event(2, 'With the stack trace attached'), payload: { ...event(2, 'With the stack trace attached').payload, reply_to_id: 1 } });
            const meta = (await fabric.snapshot(owner, agent)).state.meta[ticketId];
            assert.ok(meta.owned.length >= 1, 'ticket owns its input');
            triggerId = meta.owned[0];
        });

        await check('worker read: mirrored once, re-reading the same input records nothing new', async () => {
            const reads = await fabric.readAccounting(owner, agent);
            assert.equal(reads.totals.read_events, 0, 'nothing read yet');
            const worker = fabric.worker(owner, agent, ticketId);
            await worker.command('read', { trigger_ids: [triggerId] });
            await worker.command('read', { trigger_ids: [triggerId] });
            const mirrored = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent, ticketId]);
            assert.equal(mirrored, 1, 'one durable read row');
            const after = await fabric.readAccounting(owner, agent);
            assert.equal(after.tickets.length, 1);
            assert.equal(after.tickets[0].ticket_id, ticketId);
            assert.equal(after.tickets[0].read_events, 1);
            assert.equal(after.tickets[0].messages_read, 1);
            assert.ok(after.tickets[0].first_read_at && after.tickets[0].last_read_at);
            assert.deepEqual(after.totals, { read_events: 1, messages_read: 1, tickets_read: 1 });
        });

        await check('API: read-accounting answers for the owner and 404s for another person', async () => {
            const res = await t.get(`/api/v1/fabric/${agent}/read-accounting`, { as: alice });
            assert.equal(res.status, 200);
            assert.equal(res.json().totals.messages_read, 1);
            const other = await t.get(`/api/v1/fabric/${agent}/read-accounting`, { as: bob });
            assert.equal(other.status, 404, 'another person gets the not-found answer');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`READ-ACCOUNTING FAIL: ${err && err.stack || err}\n`); process.exit(1); });
