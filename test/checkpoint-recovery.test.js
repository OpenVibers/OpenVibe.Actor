'use strict';
/**
 * Boot recovery says why a stopped task was not continued (plan AW-06). A synthetic restart over tasks with a valid,
 * absent, unreadable, superseded and closed checkpoint: only the valid one is resumed, each failure names its own
 * reason, and an action the saved step had started without a recorded result is named and never run again. An action
 * whose result the event log holds is said to have finished; a fork is never started over from its parent's step once
 * it ran; the cap says its real numbers; and a retry after an unsure action waits for the person to say they checked,
 * in Chat, on the task and through the Action Center's retry API. A reused call id never lets an older result settle a
 * newer action, nor drops the person's choice; a fork keeps its words without a checkpoint key; and an answer names the
 * question it answers, so a late repeat never answers the next action card.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recoveryDetail, recoveryUnsure, reconcileActing, snapshot, RECOVERY, RECOVERY_MAX } = require('../server/runtime/checkpoint-state');
const { createLoop } = require('../server/runtime/loop');
const { reliabilityOf } = require('../server/tasks/reliability');
const { createRegistry } = require('../server/runtime/tools');
const { stripSecrets } = require('../server/runtime/checkpoints');
const configLib = require('../server/config');
const items = require('../server/actions/items');

const KEY = crypto.randomBytes(32).toString('hex');
const acting = [{ call_id: 'r1', tool: 'robot_steps', input: { robot: 'rob_secret_place', steps: ['forward 1'] }, step: 1 }];

// Four actions a saved step had started, one of each outcome the event log can hold (plan AW-06).
const four = [{ call_id: 'a1', tool: 'send_note' }, { call_id: 'a2', tool: 'pay_invoice' }, { call_id: 'a3', tool: 'robot_steps' }, { call_id: 'a4', tool: 'post_message' }];
const fourOutcomes = new Map([['a1', { outcome: 'confirmed' }], ['a2', { outcome: 'refused' }], ['a3', { outcome: 'unknown' }]]);
const ids = (list) => list.map((a) => a.call_id);

// A loop against a scripted model and a fake registry whose one acting tool counts what it really did.
const world = { sent: 0 };
const fakeRegistry = {
    get: (name) => (name === 'send_note' ? { name, acts: true, scope: 'person' } : null),
    definitions: () => [{ type: 'function', function: { name: 'send_note', description: 'send a note', parameters: { type: 'object', properties: {} } } }],
    run: async (name, input) => {
        if (input.mode === 'refuse') return { text: '{"error":"not run: a rule denies it"}', isError: true, notRun: true };
        if (input.mode === 'timeout') return { text: '{"error":"timed out after 1000 ms"}', isError: true };
        world.sent += 1;
        return { text: 'the note was sent' };
    },
};
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});
function fakeModels(script) {
    let n = 0;
    return {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true }; },
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ kind: 'answer', risk: 'low', facts: { given: [], lookup: [], derive: [] }, assumptions: [], steps: [{ goal: 'Send the notes' }] }) });
            return reply(script[Math.min(n++, script.length - 1)]);
        },
    };
}
function memoryCheckpoints() {
    const rows = [];
    return { rows, enabled: true, async save({ step, state }) { rows.push({ step, state: JSON.parse(JSON.stringify(stripSecrets(state))) }); return step; } };
}
const noteCall = (id, mode = 'ok') => ({ id, type: 'function', function: { name: 'send_note', arguments: JSON.stringify({ to: id, mode }) } });

(async () => {
    await check('recoveryDetail: each reason has its words; an open action is named and "ask again" is not offered bare', async () => {
        assert.strictEqual(recoveryDetail('absent'), RECOVERY.absent);
        assert.strictEqual(recoveryDetail('capped', { state: { acting: [] } }), RECOVERY.capped);
        const named = recoveryDetail('capped', { state: { acting } });
        assert.match(named, /interrupted twice/);
        assert.match(named, /An action had started and its result was never recorded \(robot_steps\)/);
        assert.match(named, /check it before you ask again\.$/);
        assert.ok(!/rob_secret_place|forward 1/.test(named), 'the action input is not written into the failure');
        assert.strictEqual(recoveryDetail('nonsense'), RECOVERY.absent);
    });

    await check('recoveryDetail: the cap says its real numbers, and a cap of 0 never says "twice"', async () => {
        const zero = recoveryDetail('capped', { resumes: 0, max: 0 });
        assert.ok(!/twice|third|second/.test(zero), zero);
        assert.match(zero, /resume limit of 0/);
        assert.match(recoveryDetail('capped', { resumes: 1, max: 1 }), /interrupted once before and resumed that time; Actor resumes a task at most once/);
        assert.match(recoveryDetail('capped', { resumes: 5, max: 5 }), /interrupted 5 times before .* at most 5 times/);
    });

    await check('recoveryDetail: twelve unsure actions keep the whole warning within the shown length', async () => {
        const many = Array.from({ length: 12 }, (_, i) => ({ call_id: `c${i}`, tool: `connector_tool_${String(i).padStart(2, '0')}_${'x'.repeat(60)}` }));
        const text = recoveryDetail('capped', { state: { acting: many }, outcomes: new Map([['c0', { outcome: 'confirmed' }], ['c1', { outcome: 'confirmed' }]]) });
        assert.ok(text.length <= RECOVERY_MAX, `${text.length} characters`);
        assert.match(text, /10 actions had started and their results were never recorded \(.* and 7 more\)\. They may or may not have happened, so they were not run again; check them before you ask again\.$/);
        assert.match(text, /The 2 actions it had started \(connector_tool_00_x+ and 1 more\) finished and their results are recorded/, 'four names in all, the unsure ones first');
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: text }));
        assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.fork }), 'a stop known to be clear is not unsure');
        // A task that had started and saved no step may have acted (a coding run, a step that could not be written).
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.absent }), 'no saved step is not known to be clear');
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.unreadable }), 'a step that does not open is not known to be clear');
    });

    await check('recoveryDetail reconciles confirmed, refused, unknown, missing and cleared actions', async () => {
        const split = reconcileActing({ acting: four }, fourOutcomes);
        assert.deepStrictEqual([split.cleared, ids(split.confirmed), ids(split.refused), ids(split.unknown), ids(split.missing)], [false, ['a1'], ['a2'], ['a3'], ['a4']]);
        assert.strictEqual(reconcileActing({ acting: [] }, fourOutcomes).cleared, true);
        assert.deepStrictEqual(ids(reconcileActing({ acting: four.slice(0, 1) }, new Map([['a1', { outcome: 'done?' }]])).missing), ['a1'], 'an outcome it does not know is missing');

        const all = recoveryDetail('capped', { state: { acting: four }, outcomes: fourOutcomes });
        assert.match(all, /The action it had started \(send_note\) finished and its result is recorded on this task/);
        assert.match(all, /The action it had started \(pay_invoice\) was refused before it ran, so it did not happen\./);
        assert.match(all, /2 actions had started without a clear result \(post_message: never recorded; robot_steps: ended in an error or a timeout\)\. They may or may not have happened, so they were not run again; check them before you ask again\.$/);
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: all }));

        const settled = recoveryDetail('capped', { state: { acting: four.slice(0, 2) }, outcomes: fourOutcomes });
        assert.ok(!/may or may not/.test(settled), settled);
        assert.match(settled, /Ask again\.$/);
        assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: settled }), 'a finished and a refused action are settled: one tap');

        const timedOut = recoveryDetail('capped', { state: { acting: four.slice(2, 3) }, outcomes: fourOutcomes });
        assert.match(timedOut, /An action had started and ended in an error or a timeout \(robot_steps\), so its result is not clear\. It may or may not have happened/);
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: timedOut }), 'a timeout is never settled');
        assert.strictEqual(recoveryDetail('capped', { state: { acting: [] }, outcomes: fourOutcomes }), RECOVERY.capped, 'a cleared step says only the reason');

        // Three of each, every name long, on the longest reason: the whole warning still fits where it is shown.
        const long = (p, i) => ({ call_id: `${p}${i}`, tool: `${p}_connector_tool_${i}_${'y'.repeat(60)}` });
        const big = ['c', 'r', 'u', 'm'].flatMap((p) => [0, 1, 2].map((i) => long(p, i)));
        const bigOutcomes = new Map(big.filter((a) => a.call_id[0] !== 'm').map((a) => [a.call_id, { outcome: { c: 'confirmed', r: 'refused', u: 'unknown' }[a.call_id[0]] }]));
        for (const reason of ['unreadable', 'capped', 'forkAbsent']) {
            const text = recoveryDetail(reason, { state: { acting: big }, outcomes: bigOutcomes, resumes: 12, max: 12 });
            assert.ok(text.length <= RECOVERY_MAX, `${reason}: ${text.length} characters`);
            assert.match(text, /6 actions had started without a clear result .* check them before you ask again\.$/);
        }
    });

    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    const zoe = t.network.addUser('zoe');
    const owner = `user:${zoe.subject}`;
    const s = t.ctx.s;
    const cps = t.ctx.checkpoints;
    const task = async (name, fields) => {
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: owner, task: name, mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        await store.updateTask(s, id, fields);
        return id;
    };
    try {
        await check('a synthetic restart resumes only the valid checkpoint and explains every other task', async () => {
            const valid = await task('valid', { state: 'running', resumes: 0 });
            await cps.save({ taskId: valid, step: 1, state: { v: 1 } });
            const absent = await task('absent', { state: 'running', resumes: 1 });
            const unreadable = await task('unreadable', { state: 'running', resumes: 0 });
            await s.db.query('INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ($1, 1, $2, $3)', [unreadable, s.iso(), 'v1:AAAA:AAAA:AAAA']);
            const openAction = await task('open action', { state: 'running', resumes: 2 });
            await cps.save({ taskId: openAction, step: 1, state: { v: 1, acting } });
            const superseded = await task('superseded', { state: 'running', resumes: 2 });
            await cps.save({ taskId: superseded, step: 1, state: { v: 1, acting } });
            await cps.save({ taskId: superseded, step: 2, state: { v: 1, acting: [] } });
            const closed = await task('closed', { state: 'succeeded', resumes: 0, finished_at: s.iso() });
            await cps.save({ taskId: closed, step: 1, state: { v: 1, acting } });

            const out = await t.ctx.engine.resumeInterrupted();
            assert.deepStrictEqual(out.resumed, [valid]);
            assert.deepStrictEqual([...out.failed].sort(), [absent, unreadable, openAction, superseded].sort());
            const row = (id) => store.getTask(s, id);

            const a = await row(absent);
            assert.strictEqual(a.error_code, 'actor.task.interrupted');
            assert.strictEqual(a.error_detail, RECOVERY.absent);
            assert.strictEqual((await row(unreadable)).error_detail, RECOVERY.unreadable);
            const o = await row(openAction);
            assert.match(o.error_detail, /interrupted twice/);
            assert.match(o.error_detail, /never recorded \(robot_steps\)/);
            assert.strictEqual(Number(o.resumes), 2, 'the failure does not count as another resume');
            assert.strictEqual((await row(superseded)).error_detail, RECOVERY.capped, 'a later step recorded the result: nothing is uncertain');
            const c = await row(closed);
            assert.strictEqual(c.state, 'succeeded', 'a closed task is left alone');
            assert.strictEqual(c.error_detail, null);

            // The person reads the reason on the task, not a generic "ask again".
            const page = await t.get(`/tasks/${openAction}`, { as: zoe });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /its result was never recorded \(robot_steps\)/);
        });

        await check('a saved remember whose result the event log holds is reported finished, not unrecorded', async () => {
            const saved = await task('saved memory', { state: 'running', resumes: 2 });
            await cps.save({ taskId: saved, step: 1, state: { v: 1, acting: [{ call_id: 'm1', tool: 'remember', input: { text: 'I prefer metric units' }, step: 1, after_seq: 0 }] } });
            await store.appendEvent(s, saved, { kind: 'output', step: 'tool_result', tool: 'remember', call_id: 'm1', text: 'Saved for this person (mem_1). It is active now and will be recalled in later tasks.' });
            const mixed = await task('mixed', { state: 'running', resumes: 2 });
            await cps.save({ taskId: mixed, step: 1, state: { v: 1, acting: [{ call_id: 'm2', tool: 'remember', input: {}, step: 1, after_seq: 0 }, { call_id: 'r2', tool: 'robot_steps', input: {}, step: 1, after_seq: 0 }] } });
            await store.appendEvent(s, mixed, { kind: 'output', step: 'tool_result', tool: 'remember', call_id: 'm2', text: 'Saved for this person (mem_2).' });
            // A tool_call alone, or another task's result with the same id, is not this action's result.
            await store.appendEvent(s, mixed, { kind: 'output', step: 'tool_call', tool: 'robot_steps', call_id: 'r2' });
            await store.appendEvent(s, saved, { kind: 'output', step: 'tool_result', tool: 'robot_steps', call_id: 'r2', text: 'moved' });

            const out = await t.ctx.engine.resumeInterrupted();
            assert.ok(out.failed.includes(saved) && out.failed.includes(mixed));
            const a = (await store.getTask(s, saved)).error_detail;
            assert.ok(!/never recorded|may or may not/.test(a), a);
            assert.match(a, /The action it had started \(remember\) finished and its result is recorded on this task/);
            assert.match(a, /Ask again\.$/);
            assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: a }));
            const b = (await store.getTask(s, mixed)).error_detail;
            assert.match(b, /\(remember\) finished and its result is recorded/);
            assert.match(b, /An action had started and its result was never recorded \(robot_steps\)\./);
        });

        await check('a fork is never started over from its parent\'s step once it ran; one only ever queued is not a resume', async () => {
            const parent = await task('parent', { state: 'succeeded', finished_at: s.iso() });
            await cps.save({ taskId: parent, step: 1, state: { v: 1 } });
            const fork = (name, fields) => task(name, { parent_id: parent, fork_of_step: 1, ...fields });
            const ranBare = await fork('fork ran, saved nothing', { state: 'running', resumes: 0 });
            const ranUnreadable = await fork('fork ran, own step unreadable', { state: 'running', resumes: 0 });
            await s.db.query('INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ($1, 2, $2, $3)', [ranUnreadable, s.iso(), 'v1:AAAA:AAAA:AAAA']);
            const queued = await fork('fork never started', { state: 'queued', resumes: 0 });

            const out = await t.ctx.engine.resumeInterrupted();
            for (const id of [ranBare, ranUnreadable, queued]) assert.ok(!out.resumed.includes(id), `${id} is not resumed from the parent's step`);
            assert.ok(out.failed.includes(ranBare) && out.failed.includes(ranUnreadable));
            assert.strictEqual((await store.getTask(s, ranBare)).error_detail, RECOVERY.forkAbsent);
            assert.ok(!/was not started\./.test(RECOVERY.forkAbsent), 'a fork that ran is not said never to have started');
            // A fork that ran and saved no step of its own is not known to be clear: its retry asks for a check.
            assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.forkAbsent }), 'a started fork without its own step is not known clear');
            assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.fork }), 'a fork that never started is known clear');
            const forkPage = await t.get(`/tasks/${ranBare}`, { as: zoe });
            assert.strictEqual(forkPage.status, 200);
            assert.match(forkPage.text, /<input type="checkbox" name="checked" value="1" required>/, 'its retry waits for "I checked"');
            assert.strictEqual((await store.getTask(s, ranUnreadable)).error_detail, RECOVERY.unreadable);
            assert.ok(out.requeued.includes(queued), 'a fork only ever queued starts as it would have');
            assert.strictEqual(Number((await store.getTask(s, queued)).resumes), 0, 'its first start is not counted as a resume');
        });

        await check('the registry marks only its own refusals as not run; a tool\'s error or a timeout is not one', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-aw06-'));
            fs.writeFileSync(path.join(dir, 'computer_run.js'), `module.exports = {
                name: 'computer_run', description: 'test act', input: { type: 'object', properties: {} }, scope: 'person', acts: true,
                connector: 'computers', needs: { files: 'write', network: false },
                async run(input) {
                    if (input.mode === 'throw') throw new Error('the machine went away');
                    return { text: 'its own error', isError: true, notRun: true };
                },
            };`);
            const reg = createRegistry({ dir, strict: true, log: { warn() {} } });
            const ME = `user:${zoe.subject}`;
            const policy = { settings: { files: 'read', network: 'on', unattended: null }, site: [], person: [] };
            const refused = await reg.run('computer_run', {}, { requester: ME, runPolicy: policy });
            assert.strictEqual(refused.isError, true);
            assert.strictEqual(refused.notRun, true, 'a setting that refuses the call: nothing ran');
            assert.strictEqual((await reg.run('no_such_tool', {}, { requester: ME })).notRun, true);
            const own = await reg.run('computer_run', {}, { requester: ME });
            assert.strictEqual(own.isError, true);
            assert.strictEqual(own.notRun, undefined, 'a tool cannot say for itself that it did not run');
            assert.strictEqual((await reg.run('computer_run', { mode: 'throw' }, { requester: ME })).notRun, undefined);

            // A card that waits for the person is not a refusal: approving it later can still do the step (a tip is
            // paid, a mail reply is sent, a coding task starts on the approvals page), so it may yet happen.
            const card = { pending: true, id: 'apr_1', url: 'https://openvibe.actor/me/approvals/apr_1' };
            const waiting = await reg.run('computer_run', {}, { requester: ME, requestApproval: async () => card });
            assert.strictEqual(waiting.isError, true);
            assert.match(waiting.text, /must approve it first/);
            assert.notStrictEqual(waiting.notRun, true, 'a pending approval is never "refused, so it did not happen"');
            assert.strictEqual(waiting.awaiting, true, 'it is marked as waiting for the person');
            const said = await reg.run('computer_run', {}, { requester: ME, requestApproval: async () => ({ refused: 'over this week\'s allowance' }) });
            assert.strictEqual(said.notRun, true, 'a gate that refused outright: nothing ran');
            // A Day goal's ask parks the run until the person answers: it did not run, and it is not "finished" either.
            const day = { guardTool: async () => ({ text: JSON.stringify({ waiting: true }), data: { id: 'ask_1' }, park: { wait_id: 'wai_1' } }) };
            const parked = await reg.run('computer_run', {}, { requester: ME, day, taskId: 'tsk_day' });
            assert.strictEqual(parked.awaiting, true);
            assert.notStrictEqual(parked.notRun, true);
            const declined = await reg.run('computer_run', {}, { requester: ME, day: { guardTool: async () => ({ text: 'Your person declined this action. Continue without it.', isError: true }) }, taskId: 'tsk_day' });
            assert.strictEqual(declined.notRun, true, 'a declined Day action did not run');
        });

        await check('a step that waits for the person is unsure, never settled as done or refused', async () => {
            const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
            const id = await task('tip the creator', { state: 'running', resumes: 0 });
            const events = [];
            const reg = {
                ...fakeRegistry,
                run: async (name, input) => (input.mode === 'card'
                    ? { text: '{"error":"not started: the person must approve it first at https://openvibe.actor/me/approvals/apr_2."}', isError: true, awaiting: true }
                    : { text: '{"waiting":true}', awaiting: true }),
            };
            const loop = createLoop({ config, models: fakeModels([{ tools: [noteCall('w1', 'card'), noteCall('w2', 'ask')] }, { text: 'Waiting for you.' }]), registry: reg, checkpoints: memoryCheckpoints(), store: s, log: { warn() {}, log() {} } });
            await loop.run({ task: 'tip the creator', requester: owner, taskId: id, mode: 'balanced', emit: async (e) => { events.push(e); await store.appendEvent(s, id, { kind: 'output', ...e }); }, meter: async () => {}, budgetLeft: () => 1, attempt: 0 });
            assert.deepStrictEqual(events.filter((e) => e.step === 'tool_result').map((e) => [e.call_id, e.outcome]), [['w1', 'unknown'], ['w2', 'unknown']]);
            const got = await store.actionOutcomes(s, id, ['w1', 'w2']);
            assert.deepStrictEqual([...got.entries()].map(([k, v]) => [k, v.outcome]), [['w1', 'unknown'], ['w2', 'unknown']], 'an unknown outcome stays unknown, error or not');

            // At the cap, the card that may still be approved is named as unsure, not "refused, so it did not happen".
            const capped = await task('tip at the cap', { state: 'running', resumes: 2 });
            await cps.save({ taskId: capped, step: 1, state: { v: 1, acting: [{ call_id: 'w1', tool: 'agent_tip', input: {}, step: 1, after_seq: 0 }] } });
            await store.appendEvent(s, capped, { kind: 'output', ...events.find((e) => e.call_id === 'w1' && e.step === 'tool_result') });
            const out = await t.ctx.engine.resumeInterrupted();
            assert.ok(out.failed.includes(capped));
            const d = (await store.getTask(s, capped)).error_detail;
            assert.ok(!/did not happen/.test(d), d);
            assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: d }), 'its retry waits for "I checked"');
        });

        await check('an older result with the same call id never settles a newer action', async () => {
            const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
            // A model that numbers its calls per turn: both turns say "c1". The first note went out; the process died
            // after the second turn's pre-act step was saved and before its note had any result.
            const id = await task('two notes', { state: 'running', resumes: 0 });
            let alive = true;
            const sentTo = [];
            const reg = {
                ...fakeRegistry,
                run: async (name, input) => {
                    if (input.to === 'bob') { alive = false; return { text: 'the note was sent' }; }
                    sentTo.push(input.to);
                    return { text: 'the note was sent' };
                },
            };
            const call = (to) => ({ id: 'c1', type: 'function', function: { name: 'send_note', arguments: JSON.stringify({ to }) } });
            const saved = memoryCheckpoints();
            const first = createLoop({ config, models: fakeModels([{ tools: [call('ann')] }, { tools: [call('bob')] }, { text: 'Done.' }]), registry: reg, checkpoints: saved, store: s, log: { warn() {}, log() {} } });
            await first.run({ task: 'two notes', requester: owner, taskId: id, mode: 'balanced', emit: async (e) => { if (alive) await store.appendEvent(s, id, { kind: 'output', ...e }); }, meter: async () => {}, budgetLeft: () => 1, attempt: 0 });
            assert.deepStrictEqual(sentTo, ['ann']);
            const pre = saved.rows.find((r) => Array.isArray(r.state.acting) && r.state.acting.some((a) => a.input && a.input.to === 'bob'));
            assert.ok(pre, 'the pre-act step of the second note was saved');
            assert.deepStrictEqual([...(await store.actionOutcomes(s, id, ['c1'])).keys()], ['c1'], 'the log holds the first note\'s result under the same id');

            // Below the cap: the resume asks about the second note; it is not "finished before the restart".
            const asked = [];
            const results = [];
            const second = createLoop({ config, models: fakeModels([{ text: 'The notes went out.' }]), registry: reg, checkpoints: memoryCheckpoints(), store: s, log: { warn() {}, log() {} } });
            await second.run({
                task: 'two notes', requester: owner, taskId: id, mode: 'balanced', emit: async (e) => { results.push(e); }, meter: async () => {}, budgetLeft: () => 1, attempt: 1,
                resume: { step: pre.step, state: pre.state },
                askPerson: async (q) => { asked.push(q); return 'It happened, go on'; },
            });
            assert.strictEqual(asked.length, 1, 'the person is asked about the second note');
            assert.match(asked[0].input, /bob/);
            assert.ok(!results.some((e) => e.step === 'tool_result' && /finished before the restart/.test(e.text || '')), 'the first note\'s result is not the second\'s');

            // At the cap, the same saved step names the second note as unsure.
            const capped = await task('two notes at the cap', { state: 'running', resumes: 2 });
            await s.db.query('INSERT INTO task_events (task_id, seq, body, ui_detail) SELECT $2, seq, body, ui_detail FROM task_events WHERE task_id = $1', [id, capped]);
            await cps.save({ taskId: capped, step: pre.step, state: pre.state });
            const out = await t.ctx.engine.resumeInterrupted();
            assert.ok(out.failed.includes(capped));
            const d = (await store.getTask(s, capped)).error_detail;
            assert.match(d, /never recorded \(send_note\)/, d);
            assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: d }));
        });

        await check('at the cap: a timeout is unsure, a refusal and a finished action are settled, the newest result decides', async () => {
            const capped = async (name, events) => {
                const id = await task(name, { state: 'running', resumes: 2 });
                await cps.save({ taskId: id, step: 1, state: { v: 1, acting: [{ call_id: 'x1', tool: 'robot_steps', input: {}, step: 1, after_seq: 0 }] } });
                for (const e of events) await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'robot_steps', call_id: 'x1', ...e });
                return id;
            };
            // A result written before outcomes were (no outcome): an error is a timeout, never a settled action.
            const timeout = await capped('timed out', [{ is_error: true, text: '{"error":"timed out after 1000 ms"}' }]);
            const unknown = await capped('failed inside', [{ is_error: true, outcome: 'unknown', text: '{"error":"the machine went away"}' }]);
            const refused = await capped('refused', [{ is_error: true, outcome: 'refused', text: '{"error":"not run: a rule denies it"}' }]);
            const rerun = await capped('re-run after a timeout', [{ is_error: true, outcome: 'unknown', text: 'timed out' }, { outcome: 'done', text: 'the robot moved once' }]);
            const notAnError = await capped('refused but no error', [{ outcome: 'refused', text: 'moved' }]);

            const out = await t.ctx.engine.resumeInterrupted();
            for (const id of [timeout, unknown, refused, rerun, notAnError]) assert.ok(out.failed.includes(id), id);
            const detail = async (id) => (await store.getTask(s, id)).error_detail;
            for (const id of [timeout, unknown]) {
                const d = await detail(id);
                assert.match(d, /ended in an error or a timeout \(robot_steps\)/, d);
                assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: d }), 'an error is never counted settled');
            }
            const r = await detail(refused);
            assert.match(r, /\(robot_steps\) was refused before it ran, so it did not happen/);
            assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: r }));
            assert.match(await detail(rerun), /\(robot_steps\) finished and its result is recorded/);
            assert.match(await detail(notAnError), /finished and its result is recorded/, 'a result that is not an error is never a refusal');
            // The outcome is kept beside the event, not on the public one.
            assert.ok((await store.eventsAfter(s, refused, 0)).every((e) => e.outcome === undefined));
            assert.deepStrictEqual([...(await store.actionOutcomes(s, refused, ['x1', 'nope'])).entries()].map(([k, v]) => [k, v.outcome]), [['x1', 'refused']]);
        });

        await check('below the cap: a resume settles a recorded or refused action from the log and asks only about the unsure ones', async () => {
            const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
            // The original run: one note sent, one refused by a rule, one timed out. Each result is written with its outcome.
            const id = await task('send the notes', { state: 'running', resumes: 0 });
            const emitTo = (events) => async (e) => { events.push(e); await store.appendEvent(s, id, { kind: 'output', ...e }); };
            const firstEvents = [];
            world.sent = 0;
            const first = createLoop({ config, models: fakeModels([{ tools: [noteCall('a1'), noteCall('a2', 'refuse'), noteCall('a3', 'timeout')] }, { text: 'Done.' }]), registry: fakeRegistry, checkpoints: memoryCheckpoints(), store: s, log: { warn() {}, log() {} } });
            await first.run({ task: 'send the notes', requester: owner, taskId: id, mode: 'balanced', emit: emitTo(firstEvents), meter: async () => {}, budgetLeft: () => 1, attempt: 0 });
            assert.strictEqual(world.sent, 1);
            assert.deepStrictEqual(firstEvents.filter((e) => e.step === 'tool_result').map((e) => [e.call_id, e.outcome]), [['a1', 'done'], ['a2', 'refused'], ['a3', 'unknown']]);

            // The restart came before the step after them was saved: the pre-act step still holds all four (a4 never answered).
            const pre = snapshot({
                task: 'send the notes', tier: 'smart', calls: 1, plan: { assumptions: [], steps: [{ goal: 'Send the notes', state: 'active' }] },
                messages: [{ role: 'system', content: 'You are Actor.' }, { role: 'user', content: 'send the notes' }, { role: 'assistant', content: null, tool_calls: ['a1', 'a2', 'a3', 'a4'].map((c) => noteCall(c)) }],
                acting: ['a1', 'a2', 'a3', 'a4'].map((c) => ({ call_id: c, tool: 'send_note', input: { to: c }, step: 1, task_id: id, attempt: 0, after_seq: 0 })),
                seen: [], allow: new Set(['send_note']), tools: fakeRegistry.definitions(),
            });
            const asked = [];
            const saved = memoryCheckpoints();
            const events = [];
            const second = createLoop({ config, models: fakeModels([{ text: 'The notes went out.' }]), registry: fakeRegistry, checkpoints: saved, store: s, log: { warn() {}, log() {} } });
            const resumed = await second.run({
                task: 'send the notes', requester: owner, taskId: id, mode: 'balanced', emit: emitTo(events), meter: async () => {}, budgetLeft: () => 1, attempt: 1,
                resume: { step: 1, state: pre },
                askPerson: async (q) => { asked.push(q); return 'It happened, go on'; },
            });
            assert.strictEqual(world.sent, 1, 'nothing was run again');
            assert.deepStrictEqual(asked.map((q) => (/a3/.test(q.input) ? 'a3' : /a4/.test(q.input) ? 'a4' : q.input)), ['a3', 'a4'], 'asked only about the timeout and the missing one');
            assert.strictEqual(asked.length, 2, asked.map((q) => q.text).join(' | '));
            assert.ok(asked.every((q) => q.options.includes('Run it again')));
            const results = events.filter((e) => e.step === 'tool_result');
            assert.deepStrictEqual(results.map((e) => [e.call_id, e.outcome]), [['a1', 'confirmed'], ['a2', 'refused'], ['a3', 'confirmed'], ['a4', 'confirmed']]);
            assert.match(results[0].text, /finished before the restart .* did not run it again\. Result: the note was sent/);
            assert.match(results[1].text, /refused it before it ran, so it did not happen/);
            // The refused action did not happen, so its evidence line backs no claim (plan 258); the other three do.
            assert.deepStrictEqual(resumed.evidence.map((e) => e.error === true), [false, true, false, false]);
            assert.strictEqual(reliabilityOf(resumed).evidence, 3);
            const last = saved.rows[saved.rows.length - 1].state;
            assert.deepStrictEqual(last.acting, [], 'every open action is answered');
            for (const c of ['a1', 'a2', 'a3', 'a4']) assert.ok(last.messages.some((m) => m.role === 'tool' && m.tool_call_id === c), `${c} has its tool message`);

            // Every open action settled by the log: the run goes on with nobody to ask, and never stops as unresolved.
            const settledOnly = snapshot({ ...pre, acting: pre.acting.slice(0, 2), messages: [...pre.messages.slice(0, 2), { role: 'assistant', content: null, tool_calls: [noteCall('a1'), noteCall('a2')] }], allow: new Set(['send_note']), tools: fakeRegistry.definitions() });
            const third = createLoop({ config, models: fakeModels([{ text: 'The note went out.' }]), registry: fakeRegistry, checkpoints: memoryCheckpoints(), store: s, log: { warn() {}, log() {} } });
            const done3 = await third.run({ task: 'send the notes', requester: owner, taskId: id, mode: 'balanced', emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, attempt: 2, resume: { step: 1, state: settledOnly } });
            assert.ok(done3, 'the run finished');
            assert.strictEqual(world.sent, 1);
        });

        // A day run (#863) on AW-06's record: a protected step behind the approval guard is settled from the task's own
        // log like any action (not sent back through the guard to run again), only an unsure one goes back through the
        // guard, and the approved call a parked run executes writes its intent and outcomes the same way.
        const dayStub = (extra = {}) => ({
            run: async () => null,
            guarded: (name, tool) => Boolean(tool && tool.acts === true),
            safeToolInput: (name, args) => (name === 'send_note' && args && args.to ? { ...args, to: '[not shown]' } : args),
            retainDesk: async () => false,
            ...extra,
        });
        await check('a day run settles a guarded step from the log and sends only the unsure one back through its guard', async () => {
            const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
            const id = await task('send the day notes', { state: 'running', resumes: 0 });
            const position = Number(await s.db.value('SELECT last_seq FROM tasks WHERE id = $1', [id]));
            await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'send_note', call_id: 'd1' });
            await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'd1', outcome: 'done', text: 'Finished this step.' });
            const pre = snapshot({
                task: 'send the day notes', tier: 'smart', calls: 1, plan: { assumptions: [], steps: [{ goal: 'Send the notes', state: 'active' }] },
                messages: [{ role: 'system', content: 'You are Actor.' }, { role: 'user', content: 'send the day notes' }, { role: 'assistant', content: null, tool_calls: [noteCall('d1'), noteCall('d2')] }],
                acting: ['d1', 'd2'].map((c) => ({ call_id: c, tool: 'send_note', input: { to: c, mode: 'ok' }, step: 1, task_id: id, attempt: 0, after_seq: position })),
                seen: [], allow: new Set(['send_note']), tools: fakeRegistry.definitions(),
            });
            const asked = [];
            const events = [];
            world.sent = 0;
            const loop = createLoop({ config, models: fakeModels([{ text: 'The notes went out.' }]), registry: fakeRegistry, checkpoints: memoryCheckpoints(), store: s, log: { warn() {}, log() {} } });
            const out = await loop.run({
                task: 'send the day notes', requester: owner, taskId: id, mode: 'balanced', emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1, attempt: 1,
                resume: { step: 1, state: pre }, day: dayStub(),
                askPerson: async (q) => { asked.push(q); return 'Run it again'; },
            });
            assert.deepStrictEqual(asked, [], 'a guarded step needs no card');
            assert.strictEqual(world.sent, 1, 'the recorded step was not run again; only the unsure one went back through its guard');
            const results = events.filter((e) => e.step === 'tool_result');
            assert.deepStrictEqual(results.map((e) => [e.call_id, e.outcome]), [['d1', 'confirmed'], ['d2', 'done']]);
            const settled = out.evidence.find((e) => /finished before the restart/.test(e.text));
            assert.ok(settled, 'the settled step is in the evidence');
            assert.deepStrictEqual(settled.input, { to: '[not shown]', mode: 'ok' }, 'its evidence carries the safe input, not the step\'s own');
        });

        await check('a parked day call: a decline is recorded as refused, an approval writes its intent after the log\'s place', async () => {
            const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
            for (const decision of ['decline', 'answer']) {
                const id = await task('a parked day note ' + decision, { state: 'running', resumes: 0 });
                await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'send_note', call_id: 'p1' });
                await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'p1', outcome: 'unknown', text: 'Waiting for your approval.', is_error: true });
                const position = Number(await s.db.value('SELECT last_seq FROM tasks WHERE id = $1', [id]));
                const parked = snapshot({
                    task: 'a parked day note', tier: 'smart', calls: 1, plan: { assumptions: [], steps: [{ goal: 'Send the note', state: 'active' }] },
                    messages: [{ role: 'system', content: 'You are Actor.' }, { role: 'user', content: 'a parked day note' }, { role: 'assistant', content: null, tool_calls: [noteCall('p1')] },
                        { role: 'tool', tool_call_id: 'p1', content: JSON.stringify({ tool: 'send_note', result: 'Waiting for your approval.' }) }],
                    parked: { wait_id: 'wai_p1', call: { id: 'p1', tool: 'send_note', args: { to: 'p1', mode: 'ok' }, wait_id: 'wai_p1' } },
                    acting: [], seen: [], allow: new Set(['send_note']), tools: fakeRegistry.definitions(),
                });
                const events = [];
                const saved = memoryCheckpoints();
                world.sent = 0;
                const loop = createLoop({ config, models: fakeModels([{ text: 'Done.' }]), registry: fakeRegistry, checkpoints: saved, store: s, log: { warn() {}, log() {} } });
                await loop.run({
                    task: 'a parked day note', requester: owner, taskId: id, mode: 'balanced', emit: async (e) => { events.push(e); await store.appendEvent(s, id, { kind: 'output', ...e }); }, meter: async () => {}, budgetLeft: () => 1, attempt: 1,
                    resume: { step: 1, state: parked }, day: dayStub({ parkedDecision: async () => decision }),
                });
                const result = events.find((e) => e.step === 'tool_result' && e.call_id === 'p1');
                if (decision === 'decline') {
                    assert.strictEqual(world.sent, 0);
                    assert.strictEqual(result.outcome, 'refused', 'a declined call did not happen, and its record says so');
                    assert.ok(result.is_error);
                } else {
                    assert.strictEqual(world.sent, 1);
                    assert.strictEqual(result.outcome, 'done');
                    const intent = saved.rows[0].state.acting[0];
                    assert.strictEqual(intent.call_id, 'p1');
                    assert.ok(Number.isInteger(intent.after_seq) && intent.after_seq >= position, 'the parked step\'s own earlier result is not this run\'s');
                    assert.deepStrictEqual([...(await store.actionOutcomes(s, id, [intent])).values()].map((v) => v.outcome), ['confirmed'], 'a restart after it ran finds it finished');
                }
            }
        });

        await check('a resume cap of 0 says so, not "twice"', async () => {
            const max = t.config.checkpoints.maxResumes;
            t.config.checkpoints.maxResumes = 0;
            try {
                const first = await task('first interruption', { state: 'running', resumes: 0 });
                await cps.save({ taskId: first, step: 1, state: { v: 1 } });
                const out = await t.ctx.engine.resumeInterrupted();
                assert.ok(out.failed.includes(first));
                const detail = (await store.getTask(s, first)).error_detail;
                assert.ok(!/twice|third/.test(detail), detail);
                assert.match(detail, /resume limit of 0/);
            } finally { t.config.checkpoints.maxResumes = max; }
        });

        await check('the whole warning shows in Chat and on the task, and its retry waits for "I checked"; a clear stop keeps one tap', async () => {
            const many = Array.from({ length: 12 }, (_, i) => ({ call_id: `k${i}`, tool: `connector_tool_${String(i).padStart(2, '0')}_${'x'.repeat(60)}` }));
            const detail = recoveryDetail('capped', { state: { acting: many } });
            const unsure = await task('send twelve messages', { state: 'failed', error_code: 'actor.task.interrupted', error_detail: detail, finished_at: s.iso() });
            const clear = await task('a clear stop', { state: 'failed', error_code: 'actor.task.interrupted', error_detail: RECOVERY.fork, finished_at: s.iso() });
            const checkbox = /<input type="checkbox" name="checked" value="1" required>/;
            for (const path of [`/chat/${unsure}`, `/tasks/${unsure}`]) {
                const page = await t.get(path, { as: zoe });
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes(detail), `${path} shows the whole warning`);
                assert.match(page.text, checkbox, `${path}: the retry asks the person to say they checked`);
            }
            for (const path of [`/chat/${clear}`, `/tasks/${clear}`]) {
                const page = await t.get(path, { as: zoe });
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes(RECOVERY.fork), path);
                assert.match(page.text, /Try again in Best mode/, path);
                assert.ok(!checkbox.test(page.text), `${path}: a clear stop keeps the one-tap retry`);
            }
        });

        // ── The review of e18db67 (plan AW-06) ──────────────────
        const messagesFor = (turns) => [{ role: 'system', content: 'You are Actor.' }, { role: 'user', content: 'send the notes' }, ...turns];
        const noteTo = (to, id = 'c1') => ({ id, type: 'function', function: { name: 'send_note', arguments: JSON.stringify({ to }) } });
        const quietLog = { warn() {}, log() {} };
        const loopConfig = () => configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
        // Two turns that both say "c1": the first note went out ("Saved"), the second was saved as an intent.
        const twoTurns = (acting) => snapshot({
            task: 'send the notes', tier: 'smart', calls: 2, plan: { assumptions: [], steps: [{ goal: 'Send the notes', state: 'active' }] },
            messages: messagesFor([
                { role: 'assistant', content: null, tool_calls: [noteTo('ann')] },
                { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ tool: 'send_note', result: 'Saved' }) },
                { role: 'assistant', content: null, tool_calls: [noteTo('bob')] },
            ]),
            acting, seen: [], allow: new Set(['send_note']), tools: fakeRegistry.definitions(),
        });

        await check('a legacy intent is never settled by an older result of its reused call id, at the cap or below it', async () => {
            const t0 = Date.parse('2026-12-01T10:00:00.000Z');
            const at = (ms) => new Date(t0 + ms).toISOString();
            // A call's tool_call event is written after it ran, so a process stopped inside the second "c1" left only the
            // first note's tool_call and its "Saved" in the log. The previous release wrote no log position on its intent.
            const logFirst = async (id) => {
                await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'send_note', call_id: 'c1', at: at(0) });
                await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'c1', outcome: 'done', text: 'Saved', at: at(1) });
            };
            const second = { call_id: 'c1', tool: 'send_note', input: { to: 'bob' }, step: 2, started_at: at(5000) };
            const capped = await task('legacy reused id at the cap', { state: 'running', resumes: 2 });
            await logFirst(capped);
            await cps.save({ taskId: capped, step: 2, state: { v: 1, acting: [second] } });
            // Its own result, after it started, still settles it.
            const own = await task('legacy own result at the cap', { state: 'running', resumes: 2 });
            await logFirst(own);
            await store.appendEvent(s, own, { kind: 'output', step: 'tool_call', tool: 'send_note', call_id: 'c1', at: at(5200) });
            await store.appendEvent(s, own, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'c1', outcome: 'done', text: 'Saved', at: at(5300) });
            await cps.save({ taskId: own, step: 2, state: { v: 1, acting: [second] } });

            const out = await t.ctx.engine.resumeInterrupted();
            assert.ok(out.failed.includes(capped) && out.failed.includes(own));
            const d = (await store.getTask(s, capped)).error_detail;
            assert.match(d, /its result was never recorded \(send_note\)/, d);
            assert.ok(!/finished/.test(d), `the first note's "Saved" is not the second's: ${d}`);
            assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: d }), 'its retry waits for "I checked"');
            assert.match((await store.getTask(s, own)).error_detail, /\(send_note\) finished and its result is recorded/);
            const outcome = async (id, intent) => [...(await store.actionOutcomes(s, id, [intent])).keys()];
            assert.deepStrictEqual(await outcome(capped, { call_id: 'c1', tool: 'send_note' }), [], 'an intent with no position and no start time settles nothing');

            // Below the cap the same intent is asked about; nothing is run.
            const id = await task('legacy reused id below the cap', { state: 'cancelled', finished_at: s.iso() });
            await logFirst(id);
            const asked = [];
            world.sent = 0;
            const loop = createLoop({ config: loopConfig(), models: fakeModels([{ text: 'Both notes went out.' }]), registry: fakeRegistry, checkpoints: memoryCheckpoints(), store: s, log: quietLog });
            await loop.run({
                task: 'send the notes', requester: owner, taskId: id, mode: 'balanced', emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, attempt: 1,
                resume: { step: 2, state: twoTurns([{ ...second, task_id: id, attempt: 0 }]) },
                askPerson: async (q) => { asked.push(q); return 'It happened, go on'; },
            });
            assert.strictEqual(asked.length, 1, 'the person is asked about the second note');
            assert.match(asked[0].input, /bob/);
            assert.strictEqual(world.sent, 0);
        });

        await check('a reused call id answered "Run it again" runs once and gets its own reply', async () => {
            const id = await task('reused id, run again', { state: 'cancelled', finished_at: s.iso() });
            await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'send_note', call_id: 'c1' });
            await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'c1', outcome: 'done', text: 'Saved' });
            const position = Number(await s.db.value('SELECT last_seq FROM tasks WHERE id = $1', [id]));
            const asked = [];
            const events = [];
            const saved = memoryCheckpoints();
            world.sent = 0;
            const loop = createLoop({ config: loopConfig(), models: fakeModels([{ text: 'Both notes went out.' }]), registry: fakeRegistry, checkpoints: saved, store: s, log: quietLog });
            await loop.run({
                task: 'send the notes', requester: owner, taskId: id, mode: 'balanced', emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1, attempt: 1,
                resume: { step: 2, state: twoTurns([{ call_id: 'c1', tool: 'send_note', input: { to: 'bob' }, step: 2, started_at: s.iso(), task_id: id, attempt: 0, after_seq: position }]) },
                askPerson: async (q) => { asked.push(q); return 'Run it again'; },
            });
            assert.strictEqual(asked.length, 1);
            assert.strictEqual(world.sent, 1, 'the person\'s "Run it again" ran the second note once');
            assert.ok(events.some((e) => e.step === 'tool_result' && e.call_id === 'c1' && /the note was sent/.test(String(e.text))), 'its result is recorded');
            const after = saved.rows[0].state;
            assert.deepStrictEqual(after.acting, []);
            const turn = after.messages.findLastIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && /bob/.test(JSON.stringify(m.tool_calls)));
            assert.ok(turn > 0);
            assert.ok(after.messages.slice(turn + 1).some((m) => m.role === 'tool' && m.tool_call_id === 'c1'), 'the second turn has its own tool reply');
        });

        await check('without a checkpoint key a fork keeps its own words at boot, and a started one asks for a check', async () => {
            const parent = await task('no-key parent', { state: 'succeeded', finished_at: s.iso() });
            const ran = await task('no-key fork that ran', { parent_id: parent, fork_of_step: 1, state: 'running', resumes: 0 });
            const queued = await task('no-key fork never started', { parent_id: parent, fork_of_step: 1, state: 'queued', resumes: 0 });
            const plain = await task('no-key plain task', { state: 'running', resumes: 0 });
            const waiting = await task('no-key plain task never started', { state: 'queued', resumes: 0 });
            cps.enabled = false;
            let out;
            try { out = await t.ctx.engine.resumeInterrupted(); } finally { cps.enabled = true; }
            for (const id of [ran, queued, plain, waiting]) assert.ok(out.failed.includes(id), id);
            assert.strictEqual(out.failed.length, new Set(out.failed).size, 'each task is failed once');
            const ranRow = await store.getTask(s, ran);
            assert.strictEqual(ranRow.error_detail, RECOVERY.forkAbsent);
            assert.ok(recoveryUnsure({ code: ranRow.error_code, detail: ranRow.error_detail }), 'a fork that ran may have acted');
            assert.strictEqual((await store.getTask(s, queued)).error_detail, RECOVERY.fork);
            // A task that had started saved no step either (none are saved without a key): it may have acted, as a fork may.
            const plainRow = await store.getTask(s, plain);
            assert.strictEqual(plainRow.error_detail, RECOVERY.absent);
            assert.ok(recoveryUnsure({ code: plainRow.error_code, detail: plainRow.error_detail }), 'a task that ran may have acted');
            assert.strictEqual((await store.getTask(s, waiting)).error_detail, 'Actor restarted while this task was running. Nothing was charged after the restart; ask again.', 'a task only ever queued keeps the old words');
        });

        await check('an answer names its question: a late repeat never answers the next action card', async () => {
            const id = await task('two robot moves', { state: 'running', resumes: 0 });
            const robot = (cid, step) => ({ id: cid, type: 'function', function: { name: 'robot_steps', arguments: JSON.stringify({ robot: 'rob_01JZ0000000000000000000RBT', steps: [step] }) } });
            const intent = (cid, step) => ({ call_id: cid, tool: 'robot_steps', input: { robot: 'rob_01JZ0000000000000000000RBT', steps: [step] }, step: 1, started_at: s.iso(), task_id: id, attempt: 0, after_seq: 0 });
            await cps.save({ taskId: id, step: 1, state: snapshot({
                task: 'two robot moves', tier: 'smart', calls: 1, plan: { assumptions: [], steps: [{ goal: 'Move', state: 'active' }] },
                messages: messagesFor([{ role: 'assistant', content: null, tool_calls: [robot('q1', 'forward 1'), robot('q2', 'back 1')] }]),
                acting: [intent('q1', 'forward 1'), intent('q2', 'back 1')], seen: [], allow: new Set(['robot_steps']), tools: [],
            }) });
            // The row is written last (setState): its state is the signal, as the person's page reads it.
            const waiters = [];
            const update = store.updateTask;
            store.updateTask = async (...a) => {
                const row = await update(...a);
                for (const w of waiters.slice()) if (a[1] === id && a[2] && w.states.includes(a[2].state)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(row); }
                return row;
            };
            const rowIn = (...states) => new Promise((resolve) => waiters.push({ states: [...states, 'succeeded', 'failed', 'cancelled'], resolve }));
            const run = t.ctx.registry.run;
            let ran = 0;
            t.ctx.registry.run = async (name, ...rest) => { if (name === 'robot_steps') ran += 1; return run(name, ...rest); };
            const SAME = { 'sec-fetch-site': 'same-origin' };
            const post = (answer, question) => t.get(`/tasks/${id}/answer`, { as: zoe, form: { answer, ...(question == null ? {} : { question: String(question) }) }, headers: SAME });
            const questions = async () => (await store.eventsAfter(s, id, 0)).filter((e) => e.step === 'question');
            try {
                const first = rowIn('needs_you');
                assert.ok((await t.ctx.engine.resumeInterrupted()).resumed.includes(id));
                assert.strictEqual((await first).state, 'needs_you');
                const [q1] = await questions();
                const page = await t.get(`/tasks/${id}`, { as: zoe });
                assert.ok(page.text.includes(`<input type="hidden" name="question" value="${q1.seq}">`), 'the card names its question');
                const chat = await t.get(`/chat/${id}`, { as: zoe });
                assert.ok(chat.text.includes(`<input type="hidden" name="question" value="${q1.seq}">`), 'so does the Chat card');

                const next = rowIn('needs_you');
                const answered = await post('It happened, go on', q1.seq);
                assert.strictEqual(answered.headers.get('location'), `/tasks/${id}`);
                assert.strictEqual((await next).state, 'needs_you', 'the second action is asked about');
                const [, q2] = await questions();
                assert.ok(q2 && q2.seq > q1.seq);

                // The first card's form, posted again later, and a form that names no question: neither answers the second.
                assert.strictEqual((await post('Run it again', q1.seq)).headers.get('location'), `/tasks/${id}?answer=gone`);
                assert.strictEqual((await post('Run it again')).headers.get('location'), `/tasks/${id}?answer=gone`, 'an action card is answered only by its own form');
                assert.strictEqual((await store.getTask(s, id)).state, 'needs_you');
                assert.ok(!(await store.eventsAfter(s, id, 0)).some((e) => e.step === 'answer' && e.text === 'Run it again'));
                assert.strictEqual(ran, 0, 'nothing was run');

                const end = rowIn();
                assert.strictEqual((await post('Stop the task', q2.seq)).headers.get('location'), `/tasks/${id}`);
                assert.strictEqual((await end).state, 'cancelled');
                assert.strictEqual(ran, 0);
            } finally {
                store.updateTask = update;
                t.ctx.registry.run = run;
            }
        });

        await check('the Action Center never offers a one-tap Retry after an unsure stop, and its retry API waits for "checked"', async () => {
            const row = (detail) => ({ id: s.newId('tsk'), task: 'pay the invoice', state: 'failed', error_code: 'actor.task.interrupted', error_detail: detail, created_at: s.iso(), finished_at: s.iso() });
            assert.deepStrictEqual(items.taskItem(row(RECOVERY.forkAbsent)).actions, ['open'], 'a started fork without its own step');
            assert.deepStrictEqual(items.taskItem(row(recoveryDetail('capped', { state: { acting } }))).actions, ['open'], 'an unrecorded action at the cap');
            assert.match(items.taskItem(row(RECOVERY.forkAbsent)).run_error.next, /check what its last action did/);
            assert.deepStrictEqual(items.taskItem(row(RECOVERY.fork)).actions, ['open', 'retry'], 'a clear stop keeps Retry');
            assert.deepStrictEqual(items.taskItem(row(RECOVERY.absent)).actions, ['open'], 'a task that ran and saved no step');

            const SAME = { 'sec-fetch-site': 'same-origin' };
            // Its own person: this file's other tasks are zoe's, and the free tier counts tasks a day.
            const yan = t.network.addUser('yan');
            const unsure = s.newId('tsk');
            await store.insertTask(s, { id: unsure, requester: `user:${yan.subject}`, task: 'pay the invoice', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
            await store.updateTask(s, unsure, { state: 'failed', error_code: 'actor.task.interrupted', error_detail: RECOVERY.forkAbsent, finished_at: s.iso() });
            const count = async () => Number(await s.db.value('SELECT count(*) FROM tasks'));
            const before = await count();
            for (const json of [{}, { checked: 'true' }, { checked: 1 }]) {
                const refused = await t.get(`/api/v1/tasks/${unsure}/retry`, { as: yan, json, headers: SAME });
                assert.strictEqual(refused.status, 409, refused.text);
                assert.strictEqual(refused.json().code, 'actor.task.check_first');
            }
            assert.strictEqual(await count(), before, 'no run was started');
            const retried = await t.get(`/api/v1/tasks/${unsure}/retry`, { as: yan, json: { checked: true }, headers: SAME });
            assert.strictEqual(retried.status, 201, retried.text);
            assert.strictEqual(await count(), before + 1);
        });

        // ── The review of 108db98 (plan AW-06): no saved step is not "nothing happened" ──────────────────
        await check('a restart during a coding run on the person\'s machine is not called clear: its retry asks for a check', async () => {
            const SAME = { 'sec-fetch-site': 'same-origin' };
            const real = t.ctx.adapters.run.codes;
            let calls = 0;
            let started;
            const running = new Promise((resolve) => { started = resolve; });
            // The Codes adapter saves no step of Actor's: the run on the machine has started when Actor restarts.
            t.ctx.adapters.run.codes = async ({ signal }) => {
                calls += 1;
                started();
                await new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); });
                throw Object.assign(new Error('stopped'), { code: 'actor.task.cancelled' });
            };
            const kim = t.network.addUser('kim');
            try {
                const res = await t.get('/api/v1/tasks', { as: kim, json: { task: 'Fix the failing test in my project and push it', engine: { kind: 'harness', harness: 'codex' } }, headers: SAME });
                assert.strictEqual(res.status, 201, res.text);
                const id = res.json().id;
                await Promise.race([running, t.waitFor(id, ['succeeded', 'failed', 'cancelled', 'needs_you'])]);
                assert.strictEqual(calls, 1, 'the coding run started');
                assert.strictEqual(Number(await cps.count(id)), 0, 'and no step of Actor\'s was saved');

                const out = await t.ctx.engine.resumeInterrupted();
                assert.ok(out.failed.includes(id));
                const row = await store.getTask(s, id);
                assert.strictEqual(row.error_detail, RECOVERY.absent);
                assert.match(row.error_detail, /may have happened/);
                assert.ok(!/Ask again\.$/.test(row.error_detail), row.error_detail);
                assert.ok(recoveryUnsure({ code: row.error_code, detail: row.error_detail }));
                assert.deepStrictEqual(items.taskItem(row).actions, ['open'], 'the Action Center offers no one-tap Retry');
                const before = Number(await s.db.value('SELECT count(*) FROM tasks'));
                const refused = await t.get(`/api/v1/tasks/${id}/retry`, { as: kim, json: {}, headers: SAME });
                assert.strictEqual(refused.status, 409, refused.text);
                assert.strictEqual(refused.json().code, 'actor.task.check_first');
                assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM tasks')), before, 'no second coding run');
                assert.strictEqual(calls, 1);
                const page = await t.get(`/tasks/${id}?view=details`, { as: kim });
                assert.match(page.text, /<input type="checkbox" name="checked" value="1" required>/, 'the page asks "I checked"');
            } finally { t.ctx.adapters.run.codes = real; }
        });

        await check('a saved-step lookup that fails is never read as "nothing happened"', async () => {
            const id = await task('lookup fails', { state: 'running', resumes: 0 });
            const { last, count: counted } = cps;
            const broken = async () => { throw new Error('canceling statement due to statement timeout'); };
            cps.last = (tid) => (tid === id ? broken() : last(tid));
            cps.count = (tid) => (tid === id ? broken() : counted(tid));
            let out;
            try { out = await t.ctx.engine.resumeInterrupted(); } finally { cps.last = last; cps.count = counted; }
            assert.ok(out.failed.includes(id));
            const row = await store.getTask(s, id);
            assert.ok(recoveryUnsure({ code: row.error_code, detail: row.error_detail }), row.error_detail);
            assert.deepStrictEqual(items.taskItem(row).actions, ['open']);
        });
    } finally {
        await t.close();
    }
    done();
})();
