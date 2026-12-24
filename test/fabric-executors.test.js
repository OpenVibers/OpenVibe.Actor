'use strict';
/**
 * The fabric's executor adapter on Actor's real task engine, with the stand-in providers (no live model calls): an
 * explicit Chat mention is gated, routed and launched; the owner's agent actually runs it; the run's end becomes one
 * agent.report@1 on the Ticket, the Ticket ends, and one reply is posted back to the room.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');
const { createFabricAdapters } = require('../server/fabric/adapters');

const A = 'usr_01JZ0000000000000000000AAA';

(async () => {
    const posts = [];
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' }, chatClient: { post: async (args) => { posts.push(args); return { ok: true, id: 'msg_1' }; } } });
    try {
        const alice = t.network.addUser('alice'); alice.subject = A;
        const vibe = await contacts.ensureVibe(t.ctx.s, t.config, `user:${A}`);
        const agent = vibe.id;
        const owner = `user:${A}`;
        const fabric = t.ctx.fabric;

        await check('executor: a mention is gated, launched on the runtime, reported ready, ended and answered once', async () => {
            await fabric.command(owner, agent, 'configure', {
                sources: { chat: { kind: 'chat', enabled: true, self: 'agent_actor', scopes: ['global'], mentions: ['actor'], receive_all: ['global'] } },
                policy: {
                    mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix requested defects' }],
                    budget: { usd: 1, tokens: 1000, wall_minutes: 10 },
                    sources: { chat: { allowed: [A], bots: [], admission: { global: { unlisted_unaddressed: 'ignore' } } } },
                },
            });
            const intake = await fabric.onEvent({ event_id: 'ev1', event_type: 'chat.message.created', payload: {
                message_id: 1, user_subject: A, text: '@actor fix the failing test', room: { type: 'global' },
            } });
            assert.equal(intake[0].status, 'stored');
            await fabric.tick();
            const worked = await t.ctx.fabricAdapters.drainAll();
            assert.ok(worked >= 2, 'route and launch were performed');

            let state = (await fabric.snapshot(owner, agent)).state;
            const ticket = Object.values(state.tickets)[0];
            assert.ok(ticket, 'a Ticket was created');
            assert.equal(state.meta[ticket.id].tasks.length, 1, 'one task was bound to the Ticket');
            const linked = await t.ctx.s.db.many('SELECT task_id FROM actor_fabric_tasks WHERE ticket_id = $1', [ticket.id]);
            assert.equal(linked.length, 1, 'the binding committed with the task');
            const launch = state.work.find(w => w.kind === 'launch' && w.payload.ticket.id === ticket.id);
            await t.ctx.fabricAdapters.handlers(owner, agent).launch(launch.payload, { idempotency_key: launch.key });
            const recovered = await t.ctx.s.db.many('SELECT task_id FROM actor_fabric_tasks WHERE ticket_id = $1', [ticket.id]);
            assert.deepEqual(recovered, linked, 'replaying committed work after a lost settle recovers its task');

            const until = Date.now() + 20_000;
            while (Date.now() < until) {
                state = (await fabric.snapshot(owner, agent)).state;
                if (state.tickets[ticket.id].state === 'ended') break;
                await new Promise((r) => setTimeout(r, 50));
            }
            assert.equal(state.tickets[ticket.id].state, 'ended', 'the run ended the Ticket');
            assert.equal(state.tickets[ticket.id].stage, 'person/review');
            const reports = state.meta[ticket.id].reports;
            assert.equal(reports.length, 1);
            assert.equal(reports[0].state, 'ready');
            assert.ok(reports[0].summary.length > 0);
            assert.equal(state.meta[ticket.id].reports[0].pr, null);

            // The reply is stored work too: it is posted once, with the run's answer.
            await t.ctx.fabricAdapters.drainAll();
            assert.equal(posts.length, 1);
            assert.deepEqual(posts[0].room, { type: 'global' });
            assert.match(posts[0].text, /Tool said|Stand-in answer/);
        });

        await check('executor: a refused recovery settles its own claim and leaves the real follow-up runnable', async () => {
            const before = (await fabric.snapshot(owner, agent)).state;
            const ticket = Object.values(before.tickets)[0];
            assert.equal(ticket.state, 'ended');
            const initialSpend = before.meta[ticket.id].spent_usd;
            await fabric.onEvent({ event_id: 'ev2', event_type: 'chat.message.created', payload: {
                message_id: 2, reply_to_id: 1, user_subject: A, text: '@actor include one more fixture', room: { type: 'global' },
            } });
            const inputs = [];
            const taskId = 'tsk_fixture_followup';
            const mocked = createFabricAdapters({ s: t.ctx.s, config: t.config, fabric,
                agentFor: async () => ({ id: agent, owner }), runAgent: async (_ctx, _agent, input) => {
                    inputs.push(input);
                    return inputs.length === 1 ? { status: 422, code: 'fixture.refused', detail: 'Recovery refused' }
                        : { status: 201, task: { id: taskId } };
                },
            });
            const handlers = mocked.handlers(owner, agent);
            assert.equal(await fabric.drain(owner, agent, handlers), true, 'settles recovery refusal');
            let state = (await fabric.snapshot(owner, agent)).state;
            assert.equal(state.tickets[ticket.id].state, 'open');
            assert.equal(state.meta[ticket.id].reports.at(-1).state, 'failed');
            assert.equal(await fabric.drain(owner, agent, handlers), true, 'the follow-up is still claimed');
            state = (await fabric.snapshot(owner, agent)).state;
            assert.equal(inputs.length, 2);
            assert.match(inputs[0], /fix the failing test/);
            assert.match(inputs[1], /include one more fixture/);
            const work = state.work.find(w => w.kind === 'input' && w.task_id === taskId);
            assert.ok(work, 'the real adapter bound the specific claim');
            await fabric.completeTask(owner, agent, { ticket_id: ticket.id, task_id: taskId, spent_usd: 0.02,
                report: { ticket_id: ticket.id, assignment_id: taskId, state: 'ready', summary: 'Fixture complete',
                    pr: null, tests_run: [], risks: [] }, work_id: work.id, trigger_ids: [work.payload.trigger.id] });
            state = (await fabric.snapshot(owner, agent)).state;
            assert.equal(state.tickets[ticket.id].state, 'ended');
            assert.ok(Math.abs(state.meta[ticket.id].spent_usd - initialSpend - 0.02) < 1e-8);
            assert.deepEqual(state.meta[ticket.id].reports.map(r => r.state), ['ready', 'failed', 'ready']);
            assert.ok(state.reads.some(r => r.trigger_ids.includes(work.payload.trigger.id)));
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
