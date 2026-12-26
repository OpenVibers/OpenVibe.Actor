'use strict';
/**
 * Plan 18, AW-06: each tool read and completed action is noted with the task (the session: a fork is its own task)
 * and the attempt (the task's resume count) that ran it, in the checkpoint and on the run's steps. A resume, a stale
 * retry of an old checkpoint or a fork keeps the original owner, so nothing is counted twice.
 *
 * The loop runs against a scripted model, a fake registry with one acting tool (send_note) and one read (lookup), and
 * an in-memory checkpoint store that strips secrets the way the sealed one does.
 */
const { statedRates } = require('./helpers/stated-rates');
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const { stripSecrets } = require('../server/runtime/checkpoints');
const { snapshot, restore, noteSeen, seenAccount, attemptOf } = require('../server/runtime/checkpoint-state');
const configLib = require('../server/config');
const store = require('../server/tasks/store');
const { testDb } = require('./helpers/db');
const { createStore } = require('../server/db');

const failures = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

const T = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const F = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPR';
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});

function models(script) {
    let n = 0;
    return {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the note'], derive: [] }, assumptions: [], steps: [{ goal: 'Send the note' }, { goal: 'Answer' }] }) });
            const next = script[Math.min(n++, script.length - 1)];
            if (next instanceof Error) throw next;
            return reply(next);
        },
    };
}

// One registry for the whole file: the action counter is the world, and it must never move on a resume.
const world = { sent: 0, hang: false, release: null };
const tools = {
    send_note: { name: 'send_note', acts: true, scope: 'person' },
    lookup: { name: 'lookup', scope: 'public' },
};
const registry = {
    get: (name) => tools[name] || null,
    definitions: () => Object.keys(tools).map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
    run: async (name) => {
        if (name === 'lookup') return { text: 'the address is 1 Main St', sources: [] };
        world.sent += 1;
        if (world.hang) return new Promise((resolve, reject) => { world.release = reject; });
        return { text: 'the note was sent', data: { sent: true } };
    },
};

function checkpointStore() {
    const rows = new Map();
    return {
        rows,
        enabled: true,
        async save({ taskId, step, state }) { rows.set(`${taskId}|${step}`, { step, state: JSON.parse(JSON.stringify(stripSecrets(state))) }); return step; },
        last(taskId) { return [...rows.entries()].filter(([k]) => k.startsWith(`${taskId}|`)).map(([, v]) => v).sort((a, b) => b.step - a.step)[0] || null; },
    };
}

function loopWith(script, checkpoints) {
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    return createLoop({ config, models: models(script), registry, checkpoints, log: { warn() {}, log() {} } });
}

const args = (events, extra) => ({
    task: 'Look up the address and send the note', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: T, mode: 'balanced',
    emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1, ...extra,
});

const waitFor = async (fn, ms = 5000) => {
    const until = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > until) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 10));
    }
};

(async () => {
    // The checkpoint the original run leaves when the process stops after the action finished.
    let afterAction = null;

    await ok('original run, failure after the action: the checkpoint names attempt 0 for the read and the action', async () => {
        world.sent = 0;
        const cps = checkpointStore();
        const events = [];
        const loop = loopWith([{ tools: [call('lookup', { q: 'address' }, 'p1')] }, { tools: [call('send_note', { to: 'Sam' }, 'a1')] }, new Error('the process stopped')], cps);
        await assert.rejects(loop.run(args(events, { attempt: 0 })), /the process stopped/);
        assert.strictEqual(world.sent, 1);
        afterAction = cps.last(T);
        assert.deepStrictEqual(afterAction.state.acting, [], 'the action finished before the stop');
        assert.deepStrictEqual(afterAction.state.seen.map((e) => [e.call_id, e.kind, e.outcome, e.task_id, e.attempt]),
            [['p1', 'read', 'done', T, 0], ['a1', 'action', 'done', T, 0]]);
        const results = events.filter((e) => e.step === 'tool_result');
        assert.deepStrictEqual(results.map((e) => e.seen_by), [{ task_id: T, attempt: 0, attribution: 'known' }, { task_id: T, attempt: 0, attribution: 'known' }], 'each step says who ran it');
    });

    await ok('resume as attempt 1: the action is not run again, counted once, and the page says it was done before', async () => {
        const cps = checkpointStore();
        const events = [];
        const loop = loopWith([{ text: 'The note went to Sam at 1 Main St [E1].' }], cps);
        await loop.run(args(events, { attempt: 1, resume: { step: afterAction.step, state: afterAction.state } }));
        assert.strictEqual(world.sent, 1, 'no second note');
        const seen = cps.last(T).state.seen;
        assert.strictEqual(seen.length, 2, 'no record is duplicated');
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 0 }), { reads: 1, actions: 1 });
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 1 }), { reads: 0, actions: 0 }, 'the resume claims nothing it did not do');
        const line = events.find((e) => e.step === 'resume');
        assert.match(line.text, /Done before it, and not run again: 1 action and 1 read\./);
    });

    await ok('resume from a record that lost older entries: the line says at least, never the whole', async () => {
        const cut = { ...JSON.parse(JSON.stringify(afterAction.state)), seen_partial: true };
        const events = [];
        await loopWith([{ text: 'The note went to Sam at 1 Main St [E1].' }], checkpointStore()).run(args(events, { attempt: 1, resume: { step: afterAction.step, state: cut } }));
        assert.strictEqual(world.sent, 1, 'no second note');
        assert.match(events.find((e) => e.step === 'resume').text, /Done before it, and not run again: at least 1 action and 1 read\./);
    });

    await ok('a retry of the old checkpoint (attempt 2 after attempt 1 left none) keeps attempt 0 and adds only its own work', async () => {
        const cps = checkpointStore();
        const loop = loopWith([{ tools: [call('lookup', { q: 'postcode' }, 'p2')] }, { text: 'Sent [E1], postcode [E3].' }], cps);
        await loop.run(args([], { attempt: 2, resume: { step: afterAction.step, state: afterAction.state } }));
        assert.strictEqual(world.sent, 1);
        const seen = cps.last(T).state.seen;
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 0 }), { reads: 1, actions: 1 });
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 1 }), { reads: 0, actions: 0 });
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 2 }), { reads: 1, actions: 0 });
        assert.deepStrictEqual(seenAccount(seen, { task_id: T }), { reads: 2, actions: 1 });
        // Replaying a step already noted does not add it again.
        const state = restore(cps.last(T).state);
        state.seenBy = { task_id: T, attempt: 3 };
        assert.strictEqual(noteSeen(state, { call_id: 'a1', step: seen.find((e) => e.call_id === 'a1').step, tool: 'send_note', kind: 'action' }), null);
        assert.deepStrictEqual(seenAccount(state.seen, { task_id: T }), { reads: 2, actions: 1 });
    });

    await ok('a fork attributes only its own reads to itself; the original task keeps its read and action', async () => {
        const cps = checkpointStore();
        const events = [];
        const loop = loopWith([{ tools: [call('lookup', { q: 'phone' }, 'p9')] }, { text: 'Sent [E1]; phone [E3].' }], cps);
        await loop.run(args(events, { taskId: F, attempt: 0, fork: { step: afterAction.step, checkpoint: { state: afterAction.state }, change: { kind: 'instruction', instruction: 'Also find the phone.' } } }));
        assert.strictEqual(world.sent, 1, 'the fork does not send the note again');
        const seen = cps.last(F).state.seen;
        assert.deepStrictEqual(seenAccount(seen, { task_id: F }), { reads: 1, actions: 0 });
        assert.deepStrictEqual(seenAccount(seen, { task_id: T }), { reads: 1, actions: 1 });
        assert.deepStrictEqual(events.filter((e) => e.step === 'tool_result').map((e) => e.seen_by), [{ task_id: F, attempt: 0, attribution: 'known' }]);
    });

    await ok('failure before the action finished: the resume asks, and a confirmed action belongs to the attempt that started it', async () => {
        world.sent = 0;
        world.hang = true;
        const cps = checkpointStore();
        const first = loopWith([{ tools: [call('send_note', { to: 'Ana' }, 'a2')] }], cps);
        const running = first.run(args([], { attempt: 0 })).catch(() => {});
        const before = await waitFor(() => { const cp = cps.last(T); return cp && cp.state.acting.length ? cp : null; });
        world.hang = false;
        assert.deepStrictEqual(before.state.acting.map((a) => [a.call_id, a.task_id, a.attempt]), [['a2', T, 0]]);
        assert.deepStrictEqual(seenAccount(before.state.seen), { reads: 0, actions: 0 }, 'an unfinished action is not counted');
        const events = [];
        const second = loopWith([{ text: 'The note to Ana was sent [E1].' }], cps);
        await second.run(args(events, { attempt: 1, resume: { step: before.step, state: before.state }, askPerson: async () => 'It happened, go on' }));
        assert.strictEqual(world.sent, 1, 'not run again');
        const seen = cps.last(T).state.seen;
        assert.deepStrictEqual(seen.map((e) => [e.call_id, e.kind, e.outcome, e.attempt]), [['a2', 'action', 'confirmed', 0]]);
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 1 }), { reads: 0, actions: 0 });
        assert.deepStrictEqual(events.find((e) => e.step === 'tool_result').seen_by, { task_id: T, attempt: 0, attribution: 'known' });
        // The confirmed result keeps its stored call id beside its owner, so the ATIF export pairs it with its call.
        assert.deepStrictEqual(events.filter((e) => e.call_id === 'a2').map((e) => e.step), ['tool_call', 'tool_result']);
        world.release(new Error('stopped'));
        await running;
    });

    await ok('the record survives a snapshot round-trip through the secret filter', async () => {
        const state = { taskId: T, seenBy: { task_id: T, attempt: 4 }, seen: [] };
        noteSeen(state, { call_id: 'c1', step: 1, tool: 'lookup', kind: 'read', evidence: 'E1' });
        const back = restore(JSON.parse(JSON.stringify(stripSecrets(snapshot(state)))));
        assert.deepStrictEqual(back.seen, [{ call_id: 'c1', step: 1, tool: 'lookup', kind: 'read', outcome: 'done', evidence: 'E1', task_id: T, attempt: 4, attribution: 'known' }]);
    });

    await ok('legacy-missing-partial-explicit-owner: an owner the checkpoint does not name stays unknown, apart from attempt 0', async () => {
        // A checkpoint from before AW-06 has no `seen`, and its acting intents name no owner; a partial one names only
        // its task. Three actions were stopped mid-call: one legacy, one partial, one with an explicit attempt 0.
        world.sent = 0;
        const base = checkpointStore();
        const first = loopWith([{ tools: [call('lookup', { q: 'address' }, 'p1')] }, new Error('the process stopped')], base);
        await assert.rejects(first.run(args([], { attempt: 0 })), /the process stopped/);
        const legacy = JSON.parse(JSON.stringify(base.last(T)));
        delete legacy.state.seen;
        const step = legacy.state.calls;
        legacy.state.messages.push({ role: 'assistant', content: null, tool_calls: [call('send_note', { to: 'Ana' }, 'a3'), call('send_note', { to: 'Bo' }, 'a4'), call('send_note', { to: 'Cy' }, 'a5')] });
        const intent = (id, to, owner) => ({ call_id: id, tool: 'send_note', input: { to }, step, started_at: new Date(0).toISOString(), ...owner });
        legacy.state.acting = [intent('a3', 'Ana', {}), intent('a4', 'Bo', { task_id: T }), intent('a5', 'Cy', { task_id: T, attempt: 0 })];
        assert.deepStrictEqual(restore(legacy.state).seen, [], 'a legacy checkpoint restores no record, and none is made up');

        const cps = checkpointStore();
        const events = [];
        const loop = loopWith([{ text: 'The notes were sent [E2].' }], cps);
        await loop.run(args(events, { attempt: 2, resume: { step: legacy.step, state: legacy.state }, askPerson: async () => 'It happened, go on' }));
        assert.strictEqual(world.sent, 0, 'nothing is run again');
        const seen = cps.last(T).state.seen;
        assert.deepStrictEqual(seen.map((e) => [e.call_id, e.outcome, e.task_id, e.attempt, e.attribution]), [
            ['a3', 'confirmed', null, null, 'unknown'],
            ['a4', 'confirmed', T, null, 'partial'],
            ['a5', 'confirmed', T, 0, 'known'],
        ]);
        assert.deepStrictEqual(events.filter((e) => e.step === 'tool_result').map((e) => e.seen_by), [
            { task_id: null, attempt: null, attribution: 'unknown' },
            { task_id: T, attempt: null, attribution: 'partial' },
            { task_id: T, attempt: 0, attribution: 'known' },
        ], 'the page shows the same labels, never the asking attempt');
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 2 }), { reads: 0, actions: 0 }, 'the attempt that only asked claims nothing');
        assert.deepStrictEqual(seenAccount(seen, { task_id: T, attempt: 0 }), { reads: 0, actions: 1 }, 'only the explicit attempt 0 is attempt 0');
        assert.deepStrictEqual(seenAccount(seen, { attempt: null }), { reads: 0, actions: 2 }, 'unknown attempts are their own label');
        assert.deepStrictEqual(seenAccount(seen, { task_id: null }), { reads: 0, actions: 1 });
        assert.deepStrictEqual(seenAccount(seen, { attempt: 'x' }), { reads: 0, actions: 0 }, 'a filter that is not an attempt matches nothing');

        // A stored record that lost a field reads back as partial, not as the zero it would coerce to.
        const back = restore({ ...legacy.state, seen: [{ call_id: 'c9', step: 1, tool: 'lookup', kind: 'read', outcome: 'done', task_id: T }] }).seen;
        assert.deepStrictEqual(back.map((e) => [e.task_id, e.attempt, e.attribution]), [[T, null, 'partial']]);
        assert.deepStrictEqual(seenAccount(back, { task_id: T, attempt: 0 }), { reads: 0, actions: 0 });
        // A state with no owner of its own (a sub-agent, an old caller) is not attempt 0.
        const bare = { taskId: T, seen: [] };
        assert.deepStrictEqual([noteSeen(bare, { call_id: 'c1', step: 1, tool: 'lookup' })].map((e) => [e.task_id, e.attempt, e.attribution]), [[T, null, 'partial']]);
        // A run whose caller names no attempt notes an unknown attempt; one that names 0 notes 0.
        const quiet = [];
        await loopWith([{ tools: [call('lookup', { q: 'zip' }, 'p7')] }, { text: 'Found [E1].' }], checkpointStore()).run(args(quiet));
        assert.deepStrictEqual(quiet.find((e) => e.step === 'tool_result').seen_by, { task_id: T, attempt: null, attribution: 'partial' });
        // The engine's attempt: the row's count; 0 only for a first run; a resume the row never counted is unknown.
        assert.deepStrictEqual([attemptOf(null), attemptOf(undefined), attemptOf(null, { resuming: true }), attemptOf(0, { resuming: true }), attemptOf(3, { resuming: true }), attemptOf('2')], [0, 0, null, 0, 3, 2]);
    });

    const d = await testDb();
    await ok('a step keeps seen_by beside the event, never on the public event', async () => {
        const s = createStore(d.db, { now: () => Date.now() });
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', task: 'x', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        const saved = await store.appendEvent(s, id, { at: s.iso(), kind: 'output', step: 'tool_result', tool: 'lookup', text: 'ok', call_id: 'c1', seen_by: { task_id: id, attempt: 2 } });
        assert.strictEqual(saved.seen_by, undefined);
        assert.strictEqual((await store.eventsAfter(s, id, 0))[0].seen_by, undefined);
        assert.deepStrictEqual((await store.eventsDetailed(s, id, 0))[0].seen_by, { task_id: id, attempt: 2 });
    });
    await ok('seen_by and the ATIF detail are kept side by side: seen_by always, the observation only when asked', async () => {
        const s = createStore(d.db, { now: () => Date.now() });
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', task: 'x', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        const owner = { task_id: id, attempt: 1, attribution: 'known' };
        const saved = await store.appendEvent(s, id, { at: s.iso(), kind: 'output', step: 'tool_result', tool: 'lookup', text: 'ok', call_id: 'c1', full_output: 'the whole output', seen_by: owner, trajectory: { role: 'draft' } });
        assert.deepStrictEqual([saved.seen_by, saved.full_output, saved.trajectory], [undefined, undefined, undefined], 'none of it is on the public event');
        const plain = (await store.eventsDetailed(s, id, 0))[0];
        assert.deepStrictEqual([plain.call_id, plain.seen_by, plain.full_output, plain.trajectory], ['c1', owner, undefined, undefined]);
        const full = (await store.eventsDetailed(s, id, 0, { observations: true }))[0];
        assert.deepStrictEqual([full.call_id, full.seen_by, full.full_output, full.trajectory], ['c1', owner, 'the whole output', { role: 'draft' }]);
    });

    await ok('a sub-agent\'s steps and the ATIF detail are both kept, each returned only to the reader that asks for it', async () => {
        const s = createStore(d.db, { now: () => Date.now() });
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', task: 'x', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        const steps = { list: [{ title: 'Searched the web for B', full: 'Searched the web for B', ok: true }], more: 0 };
        const saved = await store.appendEvent(s, id, { at: s.iso(), kind: 'output', step: 'tool_result', tool: 'delegate', text: 'Sub-agent: 1 step, 0 findings. B', call_id: 'd1', full_output: 'the whole report', sub_steps: steps, trajectory: { role: 'draft' } });
        assert.deepStrictEqual([saved.sub_steps, saved.full_output, saved.trajectory], [undefined, undefined, undefined], 'none of it is on the public event');
        const plain = (await store.eventsDetailed(s, id, 0))[0];
        assert.deepStrictEqual([plain.sub_steps, plain.full_output, plain.trajectory], [undefined, undefined, undefined], 'a plain reader gets neither');
        const owner = (await store.eventsDetailed(s, id, 0, { childSteps: true }))[0];
        assert.deepStrictEqual([owner.sub_steps, owner.full_output, owner.trajectory], [steps, undefined, undefined], 'the owner\'s chat page gets the steps only');
        const atif = (await store.eventsDetailed(s, id, 0, { observations: true }))[0];
        assert.deepStrictEqual([atif.sub_steps, atif.full_output, atif.trajectory], [undefined, 'the whole report', { role: 'draft' }], 'the ATIF export gets the observation only');
        const both = (await store.eventsDetailed(s, id, 0, { childSteps: true, observations: true }))[0];
        assert.deepStrictEqual([both.call_id, both.sub_steps, both.full_output, both.trajectory], ['d1', steps, 'the whole report', { role: 'draft' }]);
    });

    await ok('a result keeps boot recovery\'s outcome and the ATIF detail together, neither on the public event', async () => {
        const s = createStore(d.db, { now: () => Date.now() });
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', task: 'x', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        const saved = await store.appendEvent(s, id, { at: s.iso(), kind: 'output', step: 'tool_result', tool: 'send_note', text: 'not sent', is_error: true, call_id: 'r1', outcome: 'refused', full_output: 'not sent: declined', trajectory: { role: 'draft' } });
        assert.deepStrictEqual([saved.outcome, saved.full_output, saved.trajectory], [undefined, undefined, undefined], 'none of it is on the public event');
        assert.deepStrictEqual([...(await store.actionOutcomes(s, id, ['r1'])).entries()], [['r1', { outcome: 'refused', text: 'not sent' }]], 'boot recovery reads the outcome');
        const atif = (await store.eventsDetailed(s, id, 0, { observations: true }))[0];
        assert.deepStrictEqual([atif.call_id, atif.full_output, atif.trajectory], ['r1', 'not sent: declined', { role: 'draft' }], 'the ATIF export reads its detail');
    });
    await d.close();

    process.stdout.write(failures.length ? `\n${failures.length} failed\n` : '\nall passed\n');
    process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
