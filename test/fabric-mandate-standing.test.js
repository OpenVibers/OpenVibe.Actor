'use strict';
/**
 * A stored mandate is checked again before more work starts on it (plan 251). A job that ended is reopened only while
 * its budget is not used up and, for inferred work, every lane it came from is still in auto: a lane the owner (or a
 * spent budget) put back in observe stays there even while another lane keeps the agent in auto. The executor asks
 * the same question from fresh state right before each run starts, so a launch or a follow-up that waited in the
 * queue while the lane was demoted or the budget was spent starts nothing, and a run gets only the budget left.
 */
const assert = require('node:assert/strict');
const { Engine, initial } = require('../server/fabric/engine');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');
const { createFabricAdapters } = require('../server/fabric/adapters');

const A = 'usr_01JZ0000000000000000000AAA';
const rules = () => [{ id: 'fix', enabled: true, instruction: 'Fix requested defects', mode: 'auto' }, { id: 'docs', enabled: true, instruction: 'Fix typos in docs', mode: 'auto' }];
const cfg = () => ({ sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['room'], receive_all: ['room'] } }, policy: { mode: 'auto', rules: rules(), sources: { chat: { allowed: ['alice'], bots: ['ci'], admission: {} } }, budget: { usd: 1, tokens: 1000, wall_minutes: 10 } } });
const trigger = (id, extra = {}) => ({ id, source: 'chat', actor: { source: 'chat', id: 'alice', kind: 'person' }, source_scope: 'room', threads: ['room'], occurred_at: '2026-12-23T12:00:00.000Z', text: 'Fix the broken test', addresses_agent: 'mention', ...extra });
const assessed = (id) => ({ decision: 'accept', scope: 'Fix the broken test', direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: [{ trigger_id: id, quote: 'broken test' }] }, rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'A defect fix' }, { rule_id: 'docs', matched: false, reason: 'Not docs' }] });
const report = (k, state = 'ready') => ({ ticket_id: k.id, assignment_id: 'asg_1', state, summary: 'Done', pr: null, tests_run: [], risks: [] });
const engine = () => { const e = new Engine(initial(), { now: 1000 }); e.configure(cfg()); return e; };
/** An inferred job from the CI bot, matched by the fix lane, that has ended. */
const endedInferred = () => {
    const e = engine();
    e.receive(trigger('a', { actor: { source: 'chat', id: 'ci', kind: 'bot' } }));
    const ev = e.start({ thread: 'room' });
    const k = e.decide({ evaluation: ev.id, decision: 'accept', assessment: assessed('a') }).ticket;
    assert.deepEqual(k.mandate.matched_rules, ['fix']);
    e.end({ ticket_id: k.id });
    return { e, k };
};
const resumes = (e, k) => e.s.work.filter(w => w.kind === 'launch' && w.key.startsWith(`resume:${k.id}:`));

(async () => {
    await check('reopen: a person cannot reopen inferred work after its lane went back to observe, though another lane is auto', async () => {
        const { e, k } = endedInferred();
        e.demote({ lane: 'fix', reason: 'Reading more runs first.' });
        assert.equal(e.s.policy.mode, 'auto', 'the docs lane keeps the agent in auto');
        e.receive(trigger('later'));
        assert.equal(k.state, 'ended');
        assert.equal(e.s.meta[k.id].revoked, true);
        assert.deepEqual(resumes(e, k), []);
        assert.ok(e.s.threads.room.pending.includes('later'), 'the new message goes through the gate as new work');
    });

    await check('reopen: the same follow-up reopens it once the owner promotes the lane again', async () => {
        const { e, k } = endedInferred();
        e.demote({ lane: 'fix' });
        e.promote({ lane: 'fix' });
        e.receive(trigger('later'));
        assert.equal(k.state, 'open');
        assert.equal(resumes(e, k).length, 1);
    });

    await check('attach: a pointer to the ticket cannot reopen it after its lane went back to observe', async () => {
        const { e, k } = endedInferred();
        e.demote({ lane: 'fix' });
        e.receive(trigger('pointer', { threads: ['other'], text: `Please continue ${k.id}` }));
        assert.throws(() => e.attach({ ticket_id: k.id, trigger_id: 'pointer' }), /Mandate no longer holds/);
        assert.equal(k.state, 'ended');
        assert.deepEqual(resumes(e, k), []);
    });

    await check('reopen: a job that used its whole budget is not reopened; the new ask is routed as new work', async () => {
        const e = engine();
        e.receive(trigger('a'));
        const k = e.decide({ evaluation: e.start({ thread: 'room' }).id, decision: 'accept', scope: 'Fix the broken test' }).ticket;
        assert.equal(k.mandate.strength, 'explicit');
        e.report({ ticket_id: k.id, task_id: 'tsk_1', spent_usd: 1, end: true, report: report(k) });
        assert.ok(e.s.meta[k.id].budget_stopped);
        e.receive(trigger('again', { text: 'Fix the next one too' }));
        assert.equal(k.state, 'ended');
        assert.deepEqual(resumes(e, k), []);
        assert.deepEqual(e.start({ thread: 'room' }).ids, ['again']);
    });

    // A run's cap is the lower of the agent's per-run budget and what the mandate has left; the allowance here is set
    // above the mandates below so that only the mandate decides. The clock moves only when a case says so.
    let clock = Date.now();
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1', ACTOR_FREE_PER_TASK_USD: '0.5', ACTOR_FREE_PER_DAY_USD: '1' }, now: () => clock });
    try {
        const alice = t.network.addUser('alice'); alice.subject = A;
        const owner = `user:${A}`, agent = (await contacts.ensureVibe(t.ctx.s, t.config, owner)).id, fabric = t.ctx.fabric;
        const runs = [];
        const adapters = createFabricAdapters({ s: t.ctx.s, config: t.config, fabric, agentFor: async () => ({ id: agent, owner }),
            runAgent: async (_ctx, _agent, input, options) => { runs.push({ input, options }); return { status: 201, task: { id: `tsk_run_${runs.length}` } }; } });
        const handlers = adapters.handlers(owner, agent);
        const state = async () => (await fabric.snapshot(owner, agent)).state;
        let n = 0;
        const say = (text, extra = {}) => fabric.onEvent({ event_id: `ev${++n}`, event_type: 'chat.message.created', payload: { message_id: n, user_subject: A, text, room: { type: 'global' }, ...extra } });
        const configure = () => fabric.command(owner, agent, 'configure', {
            sources: { chat: { kind: 'chat', enabled: true, self: 'agent_actor', scopes: ['global'], mentions: ['actor'], receive_all: ['global'] } },
            policy: { mode: 'auto', rules: rules(), budget: { usd: 1, tokens: 1000, wall_minutes: 10 }, sources: { chat: { allowed: [A], bots: [], admission: { global: { listed_unaddressed: 'inferred' } } } } },
        });
        const acceptInferred = async (text) => {
            const at = n + 1;
            await say(text);
            await fabric.tick();
            const s = await state();
            const ev = Object.values(s.threads).find(th => th.evaluation && th.evaluation.ids.some(id => s.triggers[id].text === text)).evaluation;
            const out = await fabric.command(owner, agent, 'decide', { evaluation: ev.id, decision: 'accept', assessment: assessed(ev.primary) });
            assert.ok(out.ticket, 'the fix lane accepted the work');
            return { ticket: out.ticket, message: at };
        };
        await configure();

        await check('launch: work queued before the owner demoted its lane starts nothing when it is dispatched', async () => {
            const { ticket } = await acceptInferred('The broken test fails on main');
            await fabric.command(owner, agent, 'demote', { lane: 'fix', reason: 'Reading more runs first.' });
            assert.equal(await fabric.drain(owner, agent, { launch: handlers.launch }), true);
            assert.equal(runs.length, 0, 'no run started');
            const s = await state();
            assert.equal(s.meta[ticket.id].reports.at(-1).state, 'failed');
            assert.match(s.meta[ticket.id].reports.at(-1).summary, /no longer in auto/);
            assert.equal(s.tickets[ticket.id].state, 'ended');
        });

        await check('input: a follow-up gets only the budget left, and none once the budget is used up', async () => {
            await fabric.command(owner, agent, 'promote', { lane: 'fix' });
            const { ticket, message } = await acceptInferred('The second broken test fails too');
            assert.equal(await fabric.drain(owner, agent, { launch: handlers.launch }), true);
            assert.equal(runs.length, 1);
            assert.equal(runs[0].options.budgetUsd, 1);
            await fabric.command(owner, agent, 'report', { ticket_id: ticket.id, task_id: 'tsk_run_1', spent_usd: 0.4, report: report(ticket, 'progress') });
            await say('It also fails on Node 22', { reply_to_id: message });
            assert.equal(await fabric.drain(owner, agent, { input: handlers.input }), true);
            assert.equal(runs.length, 2);
            assert.equal(runs[1].options.budgetUsd, 0.6, 'the run gets what is left, not the whole budget again');
            assert.match(runs[1].input, /Budget for this work: 0\.6 USD/);
            await fabric.command(owner, agent, 'report', { ticket_id: ticket.id, task_id: 'tsk_run_2', spent_usd: 0.6, report: report(ticket, 'progress') });
            let s = await state();
            assert.equal(s.tickets[ticket.id].state, 'open', 'a progress report does not end the job');
            assert.ok(s.meta[ticket.id].budget_stopped);
            // The owner promotes the lane again: the spent budget still holds the job.
            await fabric.command(owner, agent, 'promote', { lane: 'fix' });
            await say('And on Node 24', { reply_to_id: message });
            while (await fabric.drain(owner, agent, { input: handlers.input })) { /* every queued input */ }
            assert.equal(runs.length, 2, 'no run started after the budget was used up');
            s = await state();
            assert.match(s.meta[ticket.id].reports.at(-1).summary, /used its whole budget of \$1\.00/);
        });

        /** One more owner with their own agent and fabric, so each case below starts from a clean aggregate. */
        const world = async (subject, usd) => {
            const o = `user:${subject}`, ag = (await contacts.ensureVibe(t.ctx.s, t.config, o)).id;
            await fabric.command(o, ag, 'configure', {
                sources: { chat: { kind: 'chat', enabled: true, self: 'agent_actor', scopes: ['global'], mentions: ['actor'], receive_all: ['global'] } },
                policy: { mode: 'auto', rules: rules(), budget: { usd, tokens: 1000, wall_minutes: 10 }, sources: { chat: { allowed: [subject], bots: [], admission: { global: { listed_unaddressed: 'inferred' } } } } },
            });
            const st = async () => (await fabric.snapshot(o, ag)).state;
            const speak = (text, extra = {}) => fabric.onEvent({ event_id: `ev${++n}`, event_type: 'chat.message.created', payload: { message_id: n, user_subject: subject, text, room: { type: 'global' }, ...extra } });
            const accept = async (text) => {
                const at = n + 1;
                await speak(text);
                await fabric.tick();
                const s = await st();
                const ev = Object.values(s.threads).find(th => th.evaluation && th.evaluation.ids.some(id => s.triggers[id].text === text)).evaluation;
                const out = await fabric.command(o, ag, 'decide', { evaluation: ev.id, decision: 'accept', assessment: assessed(ev.primary) });
                assert.ok(out.ticket, 'the fix lane accepted the work');
                return { ticket: out.ticket, message: at };
            };
            const tasks = () => t.ctx.s.db.many('SELECT id, state, budget_task FROM tasks WHERE requester = $1 ORDER BY created_at, id', [o]);
            return { owner: o, agent: ag, state: st, speak, accept, tasks };
        };
        /** The real executor: personal.run and createTask on PGlite. The task engine only queues, so a run stays open. */
        const real = (hook = {}) => createFabricAdapters({ s: t.ctx.s, config: t.config, fabric,
            ctx: { s: t.ctx.s, config: t.config, engine: { submit() {} }, webhooks: null },
            agentFor: async (o, id) => { const fn = hook.fn; hook.fn = null; if (fn) await fn(); return contacts.get(t.ctx.s, o, id); } });

        await check('run: the owner demotes the lane while the run is prepared; the insert refuses it and no task is committed', async () => {
            const w = await world('usr_01JZ0000000000000000000CCC', 1);
            const hook = {};
            const { ticket } = await w.accept('The broken test for uploads fails on main');
            // The agent lookup is slow: the demotion commits after the first check and before the task's insert.
            hook.fn = () => fabric.command(w.owner, w.agent, 'demote', { lane: 'fix', reason: 'Reading more runs first.' });
            assert.equal(await fabric.drain(w.owner, w.agent, { launch: real(hook).handlers(w.owner, w.agent).launch }), true);
            assert.equal(hook.fn, null, 'the demotion ran during the run');
            assert.deepEqual(await w.tasks(), [], 'no task was committed');
            const s = await w.state();
            assert.match(s.meta[ticket.id].reports.at(-1).summary, /no longer in auto/);
            assert.equal(s.tickets[ticket.id].state, 'ended');
        });

        await check('run: spend recorded while the run is prepared lowers its cap to what is left', async () => {
            const w = await world('usr_01JZ0000000000000000000DDD', 0.4);
            const hook = {};
            const { ticket } = await w.accept('The broken test for search fails on main');
            hook.fn = () => fabric.command(w.owner, w.agent, 'report', { ticket_id: ticket.id, task_id: 'tsk_elsewhere', spent_usd: 0.15, report: report(ticket, 'progress') });
            assert.equal(await fabric.drain(w.owner, w.agent, { launch: real(hook).handlers(w.owner, w.agent).launch }), true);
            const rows = await w.tasks();
            assert.equal(rows.length, 1);
            assert.equal(Number(rows[0].budget_task), 0.25, 'the run may spend $0.25, not the $0.40 read before the spend landed');
        });

        await check('run: two runs at once never get the same budget left; the second waits, then gets what the first left', async () => {
            const w = await world('usr_01JZ0000000000000000000EEE', 0.4);
            const executor = real();
            const h = executor.handlers(w.owner, w.agent);
            const { ticket, message } = await w.accept('The broken test for exports fails on main');
            assert.equal(await fabric.drain(w.owner, w.agent, { launch: h.launch }), true);
            let rows = await w.tasks();
            assert.equal(rows.length, 1);
            assert.equal(Number(rows[0].budget_task), 0.4);
            // A follow-up while the first run still holds the whole $0.40.
            await w.speak('It also fails on Node 22', { reply_to_id: message });
            assert.equal(await fabric.drain(w.owner, w.agent, { input: h.input }), true);
            assert.equal((await w.tasks()).length, 1, 'the follow-up did not get the same $0.40 again');
            let s = await w.state();
            assert.equal(s.tickets[ticket.id].state, 'open');
            assert.ok(s.work.some(x => x.kind === 'input' && x.state === 'pending' && x.payload.ticket_id === ticket.id), 'the follow-up waits');
            assert.ok(!s.meta[ticket.id].reports.some(r => r.state === 'failed'), 'waiting is not a failure');
            // The first run ends having spent $0.10. Once the retry is due, the follow-up runs with the $0.30 left.
            await t.ctx.s.db.query(`UPDATE tasks SET state = 'succeeded', cost_usd = 0.1, result = $2::jsonb, finished_at = $3 WHERE id = $1`,
                [rows[0].id, JSON.stringify({ answer: 'Fixed the export test.' }), t.ctx.s.iso()]);
            await executor.onTaskState(await t.ctx.s.db.maybe('SELECT * FROM tasks WHERE id = $1', [rows[0].id]));
            s = await w.state();
            assert.equal(s.tickets[ticket.id].state, 'open', 'the waiting follow-up keeps the round open');
            clock += 61_000;
            assert.equal(await fabric.drain(w.owner, w.agent, { input: h.input }), true);
            rows = await w.tasks();
            assert.equal(rows.length, 2);
            assert.equal(Number(rows[1].budget_task), 0.3);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
