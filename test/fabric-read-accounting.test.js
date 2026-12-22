'use strict';
/**
 * S6 session-level read accounting on a real (PGlite) database: when a worker reads the
 * input it owns, the read is mirrored to actor_fabric_reads in the same transaction, and
 * GET /:agent/read-accounting reports per-Ticket read events and messages read. Reading
 * the same input twice records only the newly read messages; a start that was refused
 * (or never claimed) has no task, so its input is never counted; another person's agent
 * answers 404.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');

const isoDaysAgo = (days, at = 'T23:59:59.000Z') => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) + at;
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
            const state2 = (await fabric.snapshot(owner, agent)).state;
            const input = state2.work.find((w) => w.kind === 'input' && w.payload.ticket_id === ticketId && !w.payload.context_only);
            assert.ok(input, 'the follow-up is assigned to the ticket');
            triggerId = input.payload.trigger.id;
            assert.ok(state2.meta[ticketId].owned.includes(triggerId), 'ticket owns its follow-up');
        });

        let originId = null;
        await check('a refused start leaves the read count at zero', async () => {
            const state = (await fabric.snapshot(owner, agent)).state;
            originId = state.tickets[ticketId].trigger_id;
            const worker = fabric.worker(owner, agent, ticketId);
            await assert.rejects(() => worker.command('read', { trigger_ids: [originId] }), /did not own/, 'a queued launch has no task, so nothing was read');
            const refusal = { ticket_id: ticketId, assignment_id: ticketId, state: 'failed', summary: 'The agent could not start', pr: null, tests_run: [], risks: ['The agent could not start'] };
            let scoped = null;
            assert.equal(await fabric.drain(owner, agent, { launch: async (_payload, opts) => { scoped = opts.worker; return { assignment_failure: refusal }; } }), true);
            await assert.rejects(() => scoped.command('read', { trigger_ids: [originId] }), /did not own/, 'the refused launch scope cannot claim it');
            await assert.rejects(() => worker.command('read', { trigger_ids: [originId] }), /did not own/, 'nor any other scope');
            const after = (await fabric.snapshot(owner, agent)).state;
            assert.equal(after.tickets[ticketId].state, 'open', 'the follow-up is still queued');
            assert.equal(await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1', [agent]), 0);
            assert.equal((await fabric.readAccounting(owner, agent)).totals.read_events, 0);
        });

        await check('worker read: a bound start is mirrored once, re-reading the same input records nothing new', async () => {
            const handlers = { input: async (payload, { work_id: workId, worker }) => {
                await fabric.command(owner, agent, 'bind', { ticket_id: ticketId, task_id: 'tsk_s6_follow', work_id: workId });
                await worker.command('read', { trigger_ids: [triggerId] });
                await worker.command('read', { trigger_ids: [triggerId] });
                await assert.rejects(() => worker.command('read', { trigger_ids: [originId] }), /did not own/, 'the bound input only');
            } };
            assert.equal(await fabric.drain(owner, agent, handlers), true);
            const mirrored = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent, ticketId]);
            assert.equal(mirrored, 1, 'one durable read row');
            assert.deepEqual(await t.ctx.s.db.value('SELECT trigger_ids FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent, ticketId]), [triggerId]);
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

        const agent2 = 'agt_01JZ0000000000000000000CCC';
        await check('dedup is per agent: a second agent of the same owner keeps its own read_1', async () => {
            await t.ctx.s.db.query(`INSERT INTO actor_agents (id, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at, face, voice, model_engine, model_id, computer, apps, memory_scope, level, is_vibe)
                SELECT $2, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at, face, voice, model_engine, model_id, computer, apps, memory_scope, level, false FROM actor_agents WHERE id = $1`, [agent, agent2]);
            await fabric.command(owner, agent2, 'configure', { sources: {}, policy: policy() });
            const at = new Date().toISOString();
            await t.ctx.s.db.query(`UPDATE actor_work_fabric SET state = state || jsonb_build_object('reads', $2::jsonb, 'tickets', $3::jsonb, 'meta', $4::jsonb) WHERE agent_id = $1`, [agent2,
                JSON.stringify([{ id: 'read_1', seq: 1, at, ticket_id: 'tA', trigger_ids: ['x1'] }, { id: 'read_2', seq: 2, at, ticket_id: 'tB', trigger_ids: ['x2'] }]),
                JSON.stringify({ tA: { id: 'tA', trigger_id: 'x1', state: 'ended', threads: [] } }),
                JSON.stringify({ tA: { created_at: at, owned: [], read: ['x1'], reports: [], tasks: [], handbacks: [] } })]);
            await fabric.command(owner, agent2, 'tick');
            const mine2 = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1', [agent2]);
            assert.equal(mine2, 2, 'both of the second agent reads mirrored, read_1 included');
        });

        await check('a retried report claims no second read', async () => {
            const report = { ticket_id: ticketId, assignment_id: 'asg_1', state: 'ready', summary: 'Done', pr: null, tests_run: [], risks: [] };
            await fabric.command(owner, agent, 'report', { ticket_id: ticketId, report, end: true, spent_usd: 0, task_id: 'tsk_retry_1', read_trigger_ids: [triggerId] });
            await assert.rejects(
                () => fabric.command(owner, agent, 'report', { ticket_id: ticketId, report, end: true, spent_usd: 0, task_id: 'tsk_retry_1', read_trigger_ids: [triggerId] }),
                /ended/, 'the retried completion is refused once the ticket has ended');
            const mirrored = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent, ticketId]);
            assert.equal(mirrored, 1, 'still exactly one durable read row');
        });

        await check('30-day pruning erases the ticket reads from SQL and snapshot alike', async () => {
            const state = (await fabric.snapshot(owner, agent)).state;
            assert.equal(state.tickets[ticketId].state, 'ended', 'the reported ticket has ended');
            const aged = JSON.parse(JSON.stringify(state));
            aged.meta[ticketId].created_at = new Date(Date.now() - 40 * 86400000).toISOString();
            await t.ctx.s.db.query('UPDATE actor_work_fabric SET state = $2::jsonb WHERE agent_id = $1', [agent, JSON.stringify(aged)]);
            const pruned = (await fabric.snapshot(owner, agent)).state;
            assert.ok(!pruned.tickets[ticketId], 'the aged ticket pruned');
            assert.ok(!(pruned.reads || []).some((r) => r.ticket_id === ticketId), 'its reads leave the snapshot state');
            const mirrored = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent, ticketId]);
            assert.equal(mirrored, 0, 'and the SQL ledger');
            assert.equal((await fabric.readAccounting(owner, agent)).totals.read_events, 0, 'read-accounting no longer reports it');
        });

        await check('aged reads expire through read-accounting and the fabric tick, with no snapshot read', async () => {
            const aged = isoDaysAgo(40);
            const rawState = async () => (await t.ctx.s.db.maybe('SELECT state FROM actor_work_fabric WHERE agent_id = $1', [agent2])).state;
            const seedAged = async (id, seq, ticketId) => {
                await t.ctx.s.db.query(`INSERT INTO actor_fabric_reads (id, agent_id, owner, seq, ticket_id, trigger_ids, created_at) VALUES ($1, $2, $3, $4, $5, ARRAY['x1'], $6)`, [id, agent2, owner, seq, ticketId, aged]);
                const st = await rawState();
                const parsed = typeof st === 'string' ? JSON.parse(st) : st;
                parsed.reads = [...(parsed.reads || []), { id, seq, at: aged, ticket_id: ticketId, trigger_ids: ['x1'] }];
                await t.ctx.s.db.query('UPDATE actor_work_fabric SET state = $2::jsonb WHERE agent_id = $1', [agent2, JSON.stringify(parsed)]);
            };
            await seedAged('read_8', 8, 'tD');
            const afterAccounting = await fabric.readAccounting(owner, agent2);
            assert.ok(!afterAccounting.tickets.some((x) => x.ticket_id === 'tD'), 'read-accounting excludes the aged read');
            assert.equal(await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent2, 'tD']), 0, 'and the SQL copy is expired');
            const stAfter = await rawState();
            assert.ok(!(stAfter.reads || []).some((r) => r.ticket_id === 'tD'), 'and the snapshot copy is expired');
            await t.ctx.s.db.query(`INSERT INTO actor_fabric_reads (id, agent_id, owner, seq, ticket_id, trigger_ids, created_at) VALUES ('read_9', $1, $2, 9, 'tC', ARRAY['x9'], $3)`, [agent2, owner, aged]);
            const st2 = await rawState();
            const parsed2 = typeof st2 === 'string' ? JSON.parse(st2) : st2;
            parsed2.reads = [...(parsed2.reads || []), { id: 'read_9', seq: 9, at: aged, ticket_id: 'tC', trigger_ids: ['x9'] }];
            await t.ctx.s.db.query('UPDATE actor_work_fabric SET state = $2::jsonb WHERE agent_id = $1', [agent2, JSON.stringify(parsed2)]);
            await fabric.tick();
            assert.equal(await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent2, 'tC']), 0, 'the tick expires aged reads on its own');
        });

        await check('manual deletion erases only that ticket reads, in SQL and snapshot', async () => {
            await fabric.deleteTicket(owner, agent2, 'tA');
            const sqlLeft = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent2, 'tA']);
            assert.equal(sqlLeft, 0, 'tA reads erased from SQL');
            const otherLeft = await t.ctx.s.db.value('SELECT count(*)::int FROM actor_fabric_reads WHERE agent_id = $1 AND ticket_id = $2', [agent2, 'tB']);
            assert.equal(otherLeft, 1, 'the other ticket reads stay');
            const state2 = (await fabric.snapshot(owner, agent2)).state;
            assert.ok(!(state2.reads || []).some((r) => r.ticket_id === 'tA'), 'tA reads erased from the snapshot');
            assert.ok((state2.reads || []).some((r) => r.ticket_id === 'tB'), 'tB reads stay in the snapshot');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`READ-ACCOUNTING FAIL: ${err && err.stack || err}\n`); process.exit(1); });
