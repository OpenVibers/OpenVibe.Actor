'use strict';
/**
 * The plan's steps in the loop (plan item 247): one tool turn moves only the step in hand to done, and the next step
 * becomes the one in hand. Before the fix one turn ticked every step but the last, so the live plan said the work was
 * nearly finished after the first tool call.
 */
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')}`); } };

const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});

const PLAN = { assumptions: [], steps: [{ goal: 'Find the prices' }, { goal: 'Compare them' }, { goal: 'Check the dates' }, { goal: 'Write the answer' }] };

function make(smart, run = null, { checkpoints = null, store = null, offered = ['lookup', 'search', 'book'] } = {}) {
    let n = 0;
    const models = {
        // A stated card per tier: the run has a budget, and a capped run sends a call only on a stated price.
        resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            const sys = String((req.messages[0] || {}).content || '');
            if (/You read one task before an agent runs it/.test(sys)) return reply({ text: JSON.stringify({ kind: 'research', deliverable: 'A comparison', risk: 'low', ambiguity: 0.1 }) });
            if (/You plan one task/.test(sys)) return reply({ text: JSON.stringify(PLAN) });
            return reply(smart[Math.min(n++, smart.length - 1)]);
        },
    };
    // `book` acts (it changes something), so the loop checkpoints its intent before it runs.
    const acts = { book: { name: 'book', scope: 'person', acts: true } };
    const registry = {
        get: (name) => acts[name] || null,
        definitions: () => offered.map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        // As the real registry: a loop tool (work_list) is not one of its tools, so running it there is an error.
        run: run || (async (name, input) => (name === 'work_list' ? { text: JSON.stringify({ error: `unknown tool ${name}` }), data: null, sources: [], isError: true }
            : { text: JSON.stringify({ name, input }), data: { name, input }, sources: [{ url: `https://example.org/${input.q}`, title: name }] })),
    };
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' });
    const loop = createLoop({ config: cfg, models, registry, checkpoints, store, log: { warn() {}, log() {} } });
    const events = [];
    const args = {
        task: 'Compare the train prices from Lisbon to Porto for next week, check the dates and tell me the cheapest day',
        requester: 'user:usr_01JZ0000000000000000000AAA', taskId: 'tsk_01JZ0000000000000000000AAA',
        mode: 'balanced', signal: undefined, emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1,
    };
    return { loop, events, args };
}

// The marks of the four steps in one plan event: '✓' done, 'Now' in hand, '·' pending.
const marks = (text) => String(text).split('\n').filter((l) => /^(✓|Now|·) \d+\. /.test(l)).map((l) => l.split(' ')[0]);

(async () => {
    await ok('one tool turn moves only the step in hand to done', async () => {
        const m = make([
            { tools: [call('lookup', { q: 'prices' }, 'c1')] },
            { tools: [call('lookup', { q: 'compare' }, 'c2')] },
            { text: 'The cheapest day is Tuesday [E1].' },
        ]);
        const out = await m.loop.run(m.args);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['Now', '·', '·', '·'], 'the first step is in hand at the start');
        assert.ok(plans.some((p) => p.join() === ['✓', 'Now', '·', '·'].join()), `after the first tool turn only step 1 is done: ${JSON.stringify(plans)}`);
        assert.ok(plans.some((p) => p.join() === ['✓', '✓', 'Now', '·'].join()), `after the second only steps 1 and 2: ${JSON.stringify(plans)}`);
        assert.ok(!plans.slice(0, 2).some((p) => p.join() === ['✓', '✓', '✓', 'Now'].join()), 'no single turn ticks every step but the last');
        await m.loop.close(out.state);
    });

    await ok('a tool turn with no progress leaves the step in hand, and the replan is for that step', async () => {
        // Every call answers an upstream error: nothing was found, so no step is done, and the route tried again is
        // step 1's, not a step that was never started.
        const m = make([
            { tools: [call('lookup', { q: 'a' }, 'c1')] },
            { tools: [call('search', { q: 'b' }, 'c2')] },
            { tools: [call('lookup', { q: 'c' }, 'c3')] },
            { text: 'No prices could be fetched.' },
        ], async () => ({ isError: true, text: 'upstream 503' }));
        const out = await m.loop.run(m.args);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => ({ text: e.text, marks: marks(e.text) })).filter((x) => x.marks.length === 4);
        const working = plans.slice(0, -1);   // the last plan event is the task's end, where every step is closed
        assert.ok(working.length >= 2, `plan events while working: ${JSON.stringify(plans.map((p) => p.marks))}`);
        for (const p of working) assert.deepStrictEqual(p.marks, ['Now', '·', '·', '·'], `a failed turn ticked a step: ${p.text}`);
        const again = m.events.find((e) => e.step === 'text' && /trying another route for step/.test(e.text));
        assert.ok(again, 'the loop replans after two stalls');
        assert.match(again.text, /step 1\./, `the replan is for the stalled step: ${again.text}`);
        assert.ok(working.some((p) => /Now 1\. Try another route/.test(p.text)), 'step 1 is the one restated');
        await m.loop.close(out.state);
    });

    await ok('a rejected work_list, the only call of a turn, leaves the step in hand', async () => {
        // work_list without items changes nothing: the list is refused, so the turn made no progress and step 1 is
        // still the one in hand (before, the refusal counted as a success and step 1 showed done).
        const m = make([
            { tools: [call('work_list', {}, 'c1')] },
            { text: 'The cheapest day is Tuesday.' },
        ]);
        const out = await m.loop.run(m.args);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => ({ text: e.text, marks: marks(e.text) })).filter((x) => x.marks.length === 4);
        const working = plans.slice(0, -1);   // the last plan event is the task's end, where every step is closed
        assert.ok(working.length >= 2, `plan events while working: ${JSON.stringify(plans.map((p) => p.marks))}`);
        for (const p of working) assert.deepStrictEqual(p.marks, ['Now', '·', '·', '·'], `a refused work_list ticked a step: ${p.text}`);
        const result = m.events.find((e) => e.step === 'tool_result' && e.tool === 'work_list');
        assert.ok(result, 'the work_list call ran');
        assert.strictEqual(result.is_error, true, `the refused list is an error: ${JSON.stringify(result)}`);
        await m.loop.close(out.state);
    });

    const REFUSED = /items: give the whole list/;
    const refusedThenCorrected = async (turns) => {
        const m = make(turns);
        const out = await m.loop.run(m.args);
        const lists = m.events.filter((e) => e.step === 'tool_result' && e.tool === 'work_list');
        assert.strictEqual(lists.length, 3, `three work_list results: ${JSON.stringify(lists)}`);
        for (const r of lists.slice(0, 2)) {
            assert.strictEqual(r.is_error, true, 'a refusal is an error');
            assert.match(r.text, REFUSED, `the call reached the handler and was refused for its items: ${r.text}`);
        }
        assert.ok(!lists[2].is_error, `the corrected list ran: ${lists[2].text}`);
        assert.match(lists[2].text, /"ok":true/);
        assert.ok(!(out.state.downTools && out.state.downTools.work_list), `work_list was marked down: ${JSON.stringify(out.state.downTools)}`);
        assert.deepStrictEqual(out.state.work, [{ text: 'Find the prices', state: 'done' }], 'the corrected list is the run\'s list');
        await m.loop.close(out.state);
    };
    const LIST = { items: [{ text: 'Find the prices', state: 'done' }] };

    await ok('two refused work_lists do not put work_list down: the corrected list still runs', async () => {
        // A refusal is no progress, but work_list is the run's own list, not a tool that failed the same way twice:
        // the model corrects the list and calls it again (before, two refusals marked it down and the corrected list
        // was skipped for the rest of the task).
        await refusedThenCorrected([
            { tools: [call('work_list', {}, 'c1'), call('lookup', { q: 'prices' }, 'r1')] },
            { tools: [call('work_list', { items: 'all of it' }, 'c2'), call('lookup', { q: 'dates' }, 'r2')] },
            { tools: [call('work_list', LIST, 'c3')] },
            { text: 'The cheapest day is Tuesday.' },
        ]);
    });

    await ok('a refused work_list is not the tool the escalation withholds', async () => {
        // When the refusal is the turn's only call, the turn stalls and escalates; the escalation must not withhold
        // work_list itself, or the corrected list is refused unseen (before: "that tool is not making progress").
        await refusedThenCorrected([
            { tools: [call('work_list', {}, 'c1')] },
            { tools: [call('work_list', { items: 'all of it' }, 'c2')] },
            { tools: [call('work_list', LIST, 'c3')] },
            { text: 'The cheapest day is Tuesday.' },
        ]);
    });

    // A run stopped inside an acting call (a deploy, a crash) resumes from the checkpoint written before the call, with
    // the plan as it was before that turn. The resume finishes that turn (resolveActing), so the turn moves the step in
    // hand like any other; before, it moved nothing and the plan stayed one step behind the work for the rest of the run.
    const stoppedMidAction = async (turn = [call('book', { q: 'prices' }, 'c1')], { before = [], runArgs = {}, plan = ['active', 'pending', 'pending', 'pending'] } = {}) => {
        const saved = [];
        const checkpoints = { enabled: true, save: async ({ state }) => { saved.push(JSON.parse(JSON.stringify(state))); return {}; } };
        const first = make([...before, { tools: turn }, { text: 'unused' }], async (name, input) => {
            if (name === 'book') throw new Error('the process stopped');
            return { text: JSON.stringify({ name, input }), sources: [{ url: `https://example.org/${input && input.q}`, title: name }] };
        }, { checkpoints });
        await assert.rejects(first.loop.run({ ...first.args, ...runArgs }), /the process stopped/);
        const cp = saved.filter((st) => Array.isArray(st.acting) && st.acting.length).pop();
        assert.ok(cp, 'the intent was checkpointed before the action');
        assert.deepStrictEqual(cp.plan.steps.map((st) => st.state), plan, 'the checkpoint holds the plan before the turn');
        return cp;
    };

    await ok('a resumed action the person confirms moves the step in hand, and only that one', async () => {
        const cp = await stoppedMidAction();
        const m = make([{ tools: [call('lookup', { q: 'compare' }, 'c2')] }, { text: 'The cheapest day is Tuesday.' }]);
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => 'It happened, go on' });
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['✓', 'Now', '·', '·'], `the resumed turn is step 1's: ${JSON.stringify(plans)}`);
        assert.ok(plans.some((p) => p.join() === ['✓', '✓', 'Now', '·'].join()), `the next turn moves step 2: ${JSON.stringify(plans)}`);
        assert.ok(!plans.slice(0, -1).some((p) => p.join() === ['✓', '✓', '✓', 'Now'].join()), 'no turn moves two steps');
        await m.loop.close(out.state);
    });

    await ok('a resumed action run again that fails leaves the step in hand', async () => {
        const cp = await stoppedMidAction();
        const m = make([{ text: 'The booking failed.' }], async () => ({ isError: true, text: 'upstream 503' }));
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => 'Run it again' });
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['Now', '·', '·', '·'], `a failed re-run moved a step: ${JSON.stringify(plans)}`);
        await m.loop.close(out.state);
    });

    await ok('a work_list that shared the stopped turn runs through its own handler on resume', async () => {
        // work_list is the loop's tool, not the registry's: the resume runs it as a turn would, so the list is kept and
        // the read is a success (before, it went to the registry and came back "unknown tool work_list").
        const cp = await stoppedMidAction([call('book', { q: 'prices' }, 'c1'), call('work_list', { items: [{ text: 'Book the train', state: 'done' }, { text: 'Tell the person', state: 'open' }] }, 'c2')]);
        const m = make([{ text: 'Booked.' }]);
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => 'Run it again' });
        const list = m.events.find((e) => e.step === 'tool_result' && e.tool === 'work_list');
        assert.ok(list, 'the work_list call was answered');
        assert.ok(!list.is_error, `the resumed work_list failed: ${list.text}`);
        assert.match(list.text, /"ok":true/);
        assert.deepStrictEqual((out.state.work || []).map((it) => it.text), ['Book the train', 'Tell the person'], 'the list is kept');
        await m.loop.close(out.state);
    });

    await ok('a resumed turn with no progress counts as a stall in the progress ledger', async () => {
        // The checkpoint already holds one stall; the re-run fails, so this is the second and the step is replanned,
        // as any other turn would (before, the resumed turn never reached the ledger).
        const cp = await stoppedMidAction();
        assert.ok(cp.brain && cp.brain.progressState, 'the checkpoint keeps the progress ledger');
        cp.brain.progressState.stalls = 1;
        const m = make([{ text: 'The booking failed.' }], async () => ({ isError: true, text: 'upstream 503' }));
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => 'Run it again' });
        const again = m.events.find((e) => e.step === 'text' && /trying another route for step/.test(e.text));
        assert.ok(again, `the second stall replans: ${JSON.stringify(m.events.map((e) => e.step))}`);
        assert.match(again.text, /step 1\./);
        assert.ok(out.state.brain.progressLedger.state.replans >= 1, 'the ledger counted the replan');
        await m.loop.close(out.state);
    });

    // A task restricted to some tools (a product turn's allowedTools) is not offered work_list. One turn asks for an
    // allowed action and the unoffered list; the live loop refuses the list. Stopped inside the action, the resume must
    // refuse it the same way: before, it ran every saved call, so the list was replaced and the turn moved a step even
    // though the action run again failed.
    const RESTRICTED = { allowedTools: ['book', 'lookup'] };
    const mixedTurn = [call('book', { q: 'prices' }, 'c1'), call('work_list', { items: [{ text: 'Book the train', state: 'done' }] }, 'c2')];
    const resumeRefusesList = async (cp) => {
        const ran = [];
        const m = make([{ text: 'The booking failed.' }], async (name) => { ran.push(name); return { isError: true, text: 'upstream 503' }; });
        const out = await m.loop.run({ ...m.args, ...RESTRICTED, resume: { state: cp }, askPerson: async () => 'Run it again' });
        assert.deepStrictEqual(ran, ['book'], `only the action was run again: ${JSON.stringify(ran)}`);
        const list = m.events.find((e) => e.step === 'tool_result' && e.tool === 'work_list');
        assert.ok(list, 'the work_list call was answered');
        assert.strictEqual(list.is_error, true, `the resumed work_list ran: ${list.text}`);
        assert.match(list.text, /not offered for this task/);
        assert.strictEqual(list.call_id, 'c2', 'the refusal names its call, as the live turn\'s does');
        assert.deepStrictEqual(out.state.work || [], [], `the list was replaced: ${JSON.stringify(out.state.work)}`);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['Now', '·', '·', '·'], `a refused list and a failed action moved a step: ${JSON.stringify(plans)}`);
        const answered = out.state.messages.filter((x) => x.role === 'tool' && x.tool_call_id === 'c2');
        assert.strictEqual(answered.length, 1, 'the refused call is answered once');
        assert.match(answered[0].content, /not offered for this task/);
        await m.loop.close(out.state);
    };

    await ok('a resume keeps the turn\'s refusal of an unoffered work_list beside a failed action', async () => {
        const cp = await stoppedMidAction(mixedTurn, { runArgs: RESTRICTED });
        assert.ok(!cp.allow.includes('work_list'), `the restricted task is not offered work_list: ${JSON.stringify(cp.allow)}`);
        assert.deepStrictEqual((cp.actingRefused || []).map((x) => [x.call_id, x.why]), [['c2', 'that tool is not offered for this task']], 'the checkpoint keeps the refusal');
        await resumeRefusesList(cp);
    });

    await ok('a checkpoint from before the refusals were kept still refuses the unoffered work_list on resume', async () => {
        // The release that runs now writes no refusals: the resume checks each call against the tools offered now.
        const cp = await stoppedMidAction(mixedTurn, { runArgs: RESTRICTED });
        delete cp.actingRefused;
        await resumeRefusesList(cp);
    });

    await ok('each call of a resumed turn is journaled once with its call id and args, also one the resume refuses (ATIF export)', async () => {
        // Main's resume checks the tools offered now before it journals a call; the ATIF export (#864) needs every
        // resumed call journaled with its call id and recorded args. A call the resume refuses is journaled once, by
        // the refusal, so the export pairs each result with its own call and never doubles an id.
        const { buildTrajectory } = require('../server/agents/atif');
        const cp = await stoppedMidAction(mixedTurn, { runArgs: RESTRICTED });
        delete cp.actingRefused;
        const m = make([{ text: 'The booking failed.' }], async () => ({ isError: true, text: 'upstream 503' }));
        const out = await m.loop.run({ ...m.args, ...RESTRICTED, resume: { state: cp }, askPerson: async () => 'Run it again' });
        const callsOf = (id) => m.events.filter((e) => e.step === 'tool_call' && e.call_id === id);
        assert.strictEqual(callsOf('c1').length, 1, `the action run again is journaled once with its id: ${JSON.stringify(m.events.filter((e) => e.step === 'tool_call'))}`);
        assert.deepStrictEqual(callsOf('c1')[0].args, { q: 'prices' }, 'the resumed call keeps its recorded args');
        assert.strictEqual(callsOf('c2').length, 1, 'the refused work_list is journaled once');
        assert.ok(!m.events.some((e) => e.step === 'tool_call' && e.tool === 'book' && !e.call_id), 'no resumed call is journaled without its id');
        const traj = buildTrajectory({ id: 'tsk_1', task: m.args.task, result: { answer: 'The booking failed.' } }, m.events);
        const exported = traj.steps.filter((s) => s.tool_calls).map((s) => s.tool_calls[0]);
        assert.deepStrictEqual(exported.map((c) => c.tool_call_id), ['c1', 'c2'], `each resumed call is one export step: ${JSON.stringify(exported)}`);
        const obs = (id) => traj.steps.find((s) => s.tool_calls && s.tool_calls[0].tool_call_id === id).observation;
        assert.match(obs('c1').results[0].content, /upstream 503/, 'the re-run result is its own call\'s observation');
        assert.match(obs('c2').results[0].content, /not offered for this task/, 'the refusal is the refused call\'s observation');
        await m.loop.close(out.state);
    });

    await ok('a resume keeps the turn\'s refusal of a repeated call, and does not run it', async () => {
        // The same lookup twice before, then a third time beside an action: the live turn refuses the repeat (the loop
        // detector). The tool is offered, so only the kept refusal stops the resume from running it.
        const repeat = call('lookup', { q: 'prices' }, 'r3');
        const cp = await stoppedMidAction([call('book', { q: 'prices' }, 'c1'), repeat], {
            before: [{ tools: [call('lookup', { q: 'prices' }, 'r1')] }, { tools: [call('lookup', { q: 'prices' }, 'r2')] }],
            plan: ['done', 'done', 'active', 'pending'],
        });
        const ran = [];
        const m = make([{ text: 'The booking failed.' }], async (name) => { ran.push(name); return name === 'book' ? { isError: true, text: 'upstream 503' } : { text: 'prices', sources: [] }; });
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => 'Run it again' });
        assert.deepStrictEqual(ran, ['book'], `the refused repeat ran on resume: ${JSON.stringify(ran)}`);
        const res = m.events.find((e) => e.step === 'tool_result' && e.tool === 'lookup');
        assert.ok(res && res.is_error, `the repeat is answered as refused: ${JSON.stringify(res)}`);
        assert.match(res.text, /already called twice/);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['✓', '✓', 'Now', '·'], `a refused repeat and a failed action moved a step: ${JSON.stringify(plans)}`);
        await m.loop.close(out.state);
    });

    await ok('an action the task\'s record settled before the restart is not refused when its tool is no longer offered', async () => {
        // Main's resume (plan AW-06) settles an action from the task's own event log: its result was written before the
        // restart, so it happened and the person is not asked. If its tool has been taken off since, the resume's check
        // of the tools offered now must not answer it "not offered": that would say a finished action did not happen.
        const cp = await stoppedMidAction();
        cp.acting = cp.acting.map((a) => ({ ...a, after_seq: 1 }));
        const store = { db: {
            value: async () => 1,
            many: async () => [{ seq: 2, step: 'tool_result', call_id: 'c1', outcome: 'done', is_error: null, text: 'Booked the 08:00 train' }],
        } };
        const ran = [];
        let asked = 0;
        const m = make([{ text: 'Booked.' }], async (name) => { ran.push(name); return { text: 'ok', sources: [] }; }, { store, offered: ['lookup', 'search'] });
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => { asked += 1; return 'Run it again'; } });
        assert.strictEqual(asked, 0, 'the person is not asked about an action the record settled');
        assert.deepStrictEqual(ran, [], `the settled action ran again: ${JSON.stringify(ran)}`);
        const res = m.events.find((e) => e.step === 'tool_result' && e.call_id === 'c1');
        assert.ok(res, 'the action is answered');
        assert.ok(!res.is_error, `the finished action was refused: ${res.text}`);
        assert.strictEqual(res.outcome, 'confirmed');
        assert.match(res.text, /finished before the restart/);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['✓', 'Now', '·', '·'], `the settled action is step 1's progress: ${JSON.stringify(plans)}`);
        await m.loop.close(out.state);
    });

    await ok('a resumed turn the person\'s step edit came after moves none of the new steps (main\'s plan-edit rule)', async () => {
        // Main (plan 247, #898) writes a step edit onto the last checkpoint at once (persistEdit), with the plan's revision
        // and the note the model has not heard. Stopped inside that turn's action, the resume finishes a turn asked under
        // the old steps: its result must not tick the person's first step, nor count as progress on it.
        const cp = await stoppedMidAction();
        const goals = ['Ask the operator', 'Read the timetable', 'Note the fares', 'Write it up'];
        cp.plan.steps = goals.map((goal, i) => ({ goal, state: i === 0 ? 'active' : 'pending' }));
        cp.planEdits = 1;
        cp.planHeard = 0;
        cp.planNote = `The person edited the plan's remaining steps. Work through these from now on, in this order, and skip any step they removed:\n${goals.map((g, i) => `${i + 1}. ${g}`).join('\n')}`;
        const heard = [];
        const m = make([{ tools: [call('lookup', { q: 'operator' }, 'c2')] }, { text: 'The cheapest day is Tuesday.' }]);
        const out = await m.loop.run({ ...m.args, resume: { state: cp }, askPerson: async () => 'It happened, go on', emit: async (e) => { m.events.push(e); if (e.step === 'plan') heard.push(e.text); } });
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['Now', '·', '·', '·'], `the resumed old-plan turn ticked the person's step: ${JSON.stringify(plans)}`);
        assert.ok(/Ask the operator/.test(heard[0] || ''), 'the plan shown is the person\'s');
        // The next turn hears the new steps, and its own result moves the person's first step.
        assert.ok(plans.some((p) => p.join() === ['✓', 'Now', '·', '·'].join()), `the turn after the edit moves step 1: ${JSON.stringify(plans)}`);
        assert.ok(out.state.messages.some((msg) => msg.role === 'user' && /The person edited the plan's remaining steps/.test(String(msg.content))), 'the next turn heard the edit');
        await m.loop.close(out.state);
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
