'use strict';
/**
 * A Fabric task that a restart left running is failed at boot (resumeInterrupted). That failure must reach its
 * Ticket like any other task end: otherwise its id stays active, the Ticket never finishes after a later follow-up
 * succeeds, and the person never gets the final reply on the Source thread.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');

const A = 'usr_01JZ0000000000000000000AAA';
const policy = () => ({
    mode: 'observe', rules: [{ id: 'fix', enabled: true, instruction: 'Fix requested defects' }],
    sources: { chat: { allowed: [A], bots: [], admission: { global: { unlisted_unaddressed: 'inferred' } } } },
    budget: { usd: 1, tokens: 1000, wall_minutes: 10 },
});
const event = (id, text, extra = {}) => ({ event_id: `ev${id}`, event_type: 'chat.message.created', payload: { message_id: id, user_subject: A, text, room: { type: 'global' }, ...extra } });

(async () => {
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' } });
    try {
        const alice = t.network.addUser('alice'); alice.subject = A;
        const vibe = await contacts.ensureVibe(t.ctx.s, t.config, `user:${A}`);
        const owner = `user:${A}`, agent = vibe.id, fabric = t.ctx.fabric, db = t.ctx.s.db;
        const state = async () => (await fabric.snapshot(owner, agent)).state;
        let ticketId = null;

        /** The executor's committed task and its binding, as assign() leaves them, with the row in a chosen state. */
        const started = (taskId, taskState) => async (payload, { work_id: workId }) => {
            const trigger = payload.trigger || (await state()).triggers[payload.ticket.trigger_id];
            const at = new Date().toISOString();
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at, via, result, finished_at)
                VALUES ($1, $2, $3, 'balanced', 0.01, 1, $4, $5, $6, $7::jsonb, $8)`,
            [taskId, owner, trigger.text, taskState, at, `agent:${agent}`, taskState === 'succeeded' ? JSON.stringify({ answer: 'The follow-up is done.' }) : null, taskState === 'succeeded' ? at : null]);
            await db.query(`INSERT INTO actor_fabric_tasks (task_id, agent_id, owner, ticket_id, created_at, trigger_ids) VALUES ($1, $2, $3, $4, $5, $6)`,
                [taskId, agent, owner, ticketId, at, [trigger.id]]);
            await fabric.command(owner, agent, 'bind', { ticket_id: ticketId, task_id: taskId, work_id: workId });
        };

        await check('setup: an accepted Ticket with a follow-up', async () => {
            await fabric.command(owner, agent, 'configure', {
                sources: { chat: { kind: 'chat', enabled: true, self: 'agent_actor', scopes: ['global'], receive_all: ['global'] } },
                policy: policy(),
            });
            await fabric.command(owner, agent, 'promote', { lane: 'fix' });
            await fabric.onEvent(event(1, 'The broken test fails'));
            await fabric.tick();
            const st = await state();
            const thread = Object.keys(st.threads).find((key) => st.threads[key].evaluation);
            const primary = st.threads[thread].evaluation.primary;
            const out = await fabric.command(owner, agent, 'decide', { evaluation: st.threads[thread].evaluation.id, decision: 'accept', assessment: {
                decision: 'accept', scope: 'Fix the broken test',
                direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: [{ trigger_id: primary, quote: 'broken test' }] },
                rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'Names a broken test' }],
            } });
            ticketId = out.ticket.id;
            await fabric.onEvent(event(2, 'With the stack trace attached', { reply_to_id: 1 }));
            assert.ok((await state()).work.some((w) => w.kind === 'input' && w.payload.ticket_id === ticketId && !w.payload.context_only));
        });

        await check('a launch still running at a restart holds the Ticket open after the follow-up succeeds', async () => {
            assert.equal(await fabric.drain(owner, agent, { launch: started('tsk_s6_launch', 'running') }), true);
            assert.equal(await fabric.drain(owner, agent, { input: started('tsk_s6_follow', 'succeeded') }), true);
            await t.ctx.fabricAdapters.onTaskState(await db.maybe('SELECT * FROM tasks WHERE id = $1', ['tsk_s6_follow']));
            const st = await state();
            assert.equal(st.tickets[ticketId].state, 'open');
            assert.deepEqual(st.meta[ticketId].active_tasks, ['tsk_s6_launch']);
            assert.ok(!st.work.some((w) => w.kind === 'reply'), 'no reply while a task is still active');
        });

        await check('boot fails the interrupted task and its Ticket finishes with one reply', async () => {
            const out = await t.ctx.engine.resumeInterrupted();
            assert.ok(out.failed.includes('tsk_s6_launch'));
            assert.equal((await db.maybe('SELECT state FROM tasks WHERE id = $1', ['tsk_s6_launch'])).state, 'failed');
            const st = await state();
            assert.deepEqual(st.meta[ticketId].active_tasks, [], 'the interrupted id is no longer active');
            assert.equal(st.tickets[ticketId].state, 'ended', 'the Ticket finishes');
            assert.deepEqual(st.meta[ticketId].reports.map((r) => r.state), ['ready', 'failed']);
            const replies = st.work.filter((w) => w.kind === 'reply');
            assert.equal(replies.length, 1, 'the person gets the final reply on the Source thread');
            assert.equal(replies[0].payload.source_scope, 'global');
            const again = await t.ctx.engine.resumeInterrupted();
            assert.deepEqual(again.failed, [], 'a second boot has nothing left to fail');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`FABRIC-INTERRUPTED FAIL: ${err && err.stack || err}\n`); process.exit(1); });
