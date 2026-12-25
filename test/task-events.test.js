'use strict';
// The task page's event mapping (public/js/task-events.js): a search's result lands on its call, a call a finished
// task never answered settles as done instead of spinning forever, identical consecutive calls fold into one line
// with a count, and the run's time is the task's own (first event → last event).
const assert = require('assert');
const { lines, firstAt, duration, plan, planLine, assumingLine } = require('../public/js/task-events');

const at = (s) => `2026-10-30T10:00:${s}.000Z`;
const call = (input, s, extra) => ({ kind: 'output', step: 'tool_call', tool: 'web_search', input, at: at(s), agent: 'openai-agent', ...extra });
const result = (text, s, extra) => ({ kind: 'output', step: 'tool_result', tool: 'web_search', text, at: at(s), agent: 'openai-agent', ...extra });
const text = (t, s) => ({ kind: 'output', step: 'text', text: t, at: at(s), agent: 'openai-agent' });
const end = (state, s) => ({ kind: 'end', state, at: at(s) });

// A finished hosted search: both calls are answered, the repeated one folds into "×2", the sources are in the result.
{
    const events = [
        text('Searching the web…', '00'),
        call('Eiffel Tower height', '02'), result('Searched the web for "Eiffel Tower height". The answer cites 1 source:\n- https://en.wikipedia.org/wiki/Eiffel_Tower', '04'),
        call('Eiffel Tower height', '05'), result('Searched the web for "Eiffel Tower height". The answer cites 1 source:\n- https://en.wikipedia.org/wiki/Eiffel_Tower', '07'),
        text('The Eiffel Tower is **330 m** tall.', '08'),
        end('succeeded', '09'),
    ];
    const out = lines(events, { final: true, state: 'succeeded' });
    const tools = out.filter((l) => l.t === 'tool');
    const results = out.filter((l) => l.t === 'tool_result');
    const done = out.filter((l) => l.t === 'done');
    assert.strictEqual(tools.length, 1, 'identical consecutive calls fold into one line');
    assert.strictEqual(tools[0].what, 'Eiffel Tower height ×2');
    assert.deepStrictEqual(tools[0].input, { description: 'Eiffel Tower height ×2' });
    assert.strictEqual(results.length, 1, 'the folded call does not leave a second result');
    assert.strictEqual(results[0].id, tools[0].id, 'a result lands on its own call');
    assert.match(results[0].output, /en\.wikipedia\.org/);
    assert.strictEqual(results[0].duration_ms, 2000, 'the step keeps the time between its call and result');
    assert.strictEqual(done.length, 1);
    assert.strictEqual(done[0].duration_ms, 9000, 'the run time is the first and last event');
    assert.strictEqual(done[0].ok, true);
    assert.ok(!out.some((l) => l.t === 'state'), 'a finished page does not replay states over its final one');
}

// A call a finished task never answered: done with "No result", never a spinner.
{
    const out = lines([call('Eiffel Tower height', '02'), end('failed', '30')], { final: true, state: 'failed' });
    const results = out.filter((l) => l.t === 'tool_result');
    assert.strictEqual(results.length, 1, 'an unanswered call settles when the task has ended');
    assert.strictEqual(results[0].ok, null, 'no result recorded is not a success: its outcome is not known');
    assert.match(results[0].output, /No result was recorded/);
    assert.strictEqual(out.filter((l) => l.t === 'done')[0].ok, false, 'a failed task says so on its done line');
}

// While the task runs the same call is still running: no invented result, no done line, states replay.
{
    const out = lines([{ kind: 'state', state: 'running', at: at('00') }, call('Eiffel Tower height', '02')], { final: false });
    assert.strictEqual(out.filter((l) => l.t === 'tool_result').length, 0);
    assert.strictEqual(out.filter((l) => l.t === 'done').length, 0);
    assert.deepStrictEqual(out.filter((l) => l.t === 'state').map((l) => l.state), ['running']);
}

// The same call that came back differently is two lines, each with its own result (two sub-agents given the same goal);
// only a repeat that came back the same folds. A third identical repeat folds into the line it matches.
{
    const del = (input, s) => ({ kind: 'output', step: 'tool_call', tool: 'delegate', input, at: at(s) });
    const rep = (text, s, extra) => ({ kind: 'output', step: 'tool_result', tool: 'delegate', text, at: at(s), ...extra });
    const out = lines([
        del('Price of B', '01'), rep('Sub-agent: 1 step, 1 finding. B costs 42.', '02', { sub_steps: { list: [{ title: 'shop one', ok: true }], more: 0 } }),
        del('Price of B', '03'), rep('Sub-agent: 1 step, 1 finding. B costs 40.', '04', { sub_steps: { list: [{ title: 'shop two', ok: true }], more: 0 } }),
        del('Price of B', '05'), rep('Sub-agent: 1 step, 1 finding. B costs 40.', '06', { sub_steps: { list: [{ title: 'shop two', ok: true }], more: 0 } }),
    ], { final: true, state: 'succeeded' });
    const tools = out.filter((l) => l.t === 'tool');
    const results = out.filter((l) => l.t === 'tool_result');
    assert.deepStrictEqual(tools.map((l) => l.what), ['Price of B', 'Price of B ×2'], 'a different result is its own line; the same one folds');
    assert.deepStrictEqual(results.map((l) => [l.id, l.output]), [[tools[0].id, 'Sub-agent: 1 step, 1 finding. B costs 42.'], [tools[1].id, 'Sub-agent: 1 step, 1 finding. B costs 40.']]);
    assert.deepStrictEqual(results.map((l) => l.sub_steps.list[0].title), ['shop one', 'shop two'], 'each keeps its own steps');
    assert.strictEqual(results[1].duration_ms, 1000, 'the unfolded call keeps its own time');
    // Same text, different steps: still two runs.
    const steps = lines([
        del('Goal', '01'), rep('Same.', '02', { sub_steps: { list: [{ title: 'a', ok: true }] } }),
        del('Goal', '03'), rep('Same.', '04', { sub_steps: { list: [{ title: 'b', ok: false }] } }),
    ], { final: true, state: 'succeeded' });
    assert.strictEqual(steps.filter((l) => l.t === 'tool').length, 2);
}

// both-orders-open-ended-clipped-and-duplicate: two sub-agents given the same goal each settle their own row. A result
// lands on the call it names (call_id), whatever order they finish in; a call still running, settled for lack of a
// result, or whose text was cut short never folds; a second result for a call already answered lands nowhere.
{
    const del = (id, s, extra) => ({ kind: 'output', step: 'tool_call', tool: 'delegate', call_id: id, input: 'Price of B', args: { goal: 'Price of B' }, at: at(s), ...extra });
    const rep = (id, text, s, extra) => ({ kind: 'output', step: 'tool_result', tool: 'delegate', call_id: id, text, at: at(s), ...extra });
    const shape = (out) => {
        const tools = out.filter((l) => l.t === 'tool');
        return { what: tools.map((l) => l.what), results: out.filter((l) => l.t === 'tool_result').map((l) => [tools.findIndex((x) => x.id === l.id), l.output]) };
    };
    // Both orders: the second call's result first, then the first's. Each lands on its own call.
    for (const order of [['a', 'b'], ['b', 'a']]) {
        const answers = { a: 'B costs 42.', b: 'B costs 40.' };
        const out = lines([del('a', '01'), del('b', '02'), ...order.map((id, k) => rep(id, answers[id], `0${3 + k}`))], { final: true, state: 'succeeded' });
        const got = shape(out);
        assert.deepStrictEqual(got.what, ['Price of B', 'Price of B'], `order ${order}: two rows`);
        assert.deepStrictEqual(got.results.sort(), [[0, 'B costs 42.'], [1, 'B costs 40.']], `order ${order}: each result on its own call`);
        // The same answer in both orders folds once both came back.
        const same = lines([del('a', '01'), del('b', '02'), ...order.map((id, k) => rep(id, 'B costs 42.', `0${3 + k}`))], { final: true, state: 'succeeded' });
        assert.deepStrictEqual(shape(same), { what: ['Price of B ×2'], results: [[0, 'B costs 42.']] }, `order ${order}: proven same folds`);
    }
    // Open-ended: the first came back, the second is still running. Two rows; the running one has no result.
    const running = lines([del('a', '01'), rep('a', 'B costs 42.', '02'), del('b', '03')], { final: false });
    assert.deepStrictEqual(shape(running), { what: ['Price of B', 'Price of B'], results: [[0, 'B costs 42.']] }, 'a call still running is a row of its own');
    // Interleaved, with no ids (the public stream): the second call's result is not swallowed by the fold.
    const plain = (x) => { const { call_id, args, ...rest } = x; return rest; };
    const interleaved = lines([del('a', '01'), del('b', '02'), rep('a', 'B costs 42.', '03'), rep('b', 'B costs 40.', '04')].map(plain), { final: true, state: 'succeeded' });
    assert.deepStrictEqual(shape(interleaved), { what: ['Price of B', 'Price of B'], results: [[0, 'B costs 42.'], [1, 'B costs 40.']] });
    // Ended with one never answered: it settles on its own, as no result, and does not fold into the answered one.
    const ended = lines([del('a', '01'), rep('a', 'B costs 42.', '02'), del('b', '03'), end('failed', '04')], { final: true, state: 'failed' });
    assert.deepStrictEqual(shape(ended), { what: ['Price of B', 'Price of B'], results: [[0, 'B costs 42.'], [1, 'No result was recorded for this step.']] });
    // Clipped: two texts cut short at the same place cannot prove the answers were the same.
    const cutShort = `Sub-agent: 1 step, 1 finding. ${'B costs about forty two in most shops '.repeat(20)}`.slice(0, 599) + '\u2026';
    const clipped = lines([del('a', '01'), rep('a', cutShort, '02'), del('b', '03'), rep('b', cutShort, '04')], { final: true, state: 'succeeded' });
    assert.deepStrictEqual(shape(clipped).what, ['Price of B', 'Price of B'], 'a clipped result never folds');
    // A clipped goal (the event input cut at 300) with no full arguments cannot prove the same goal either.
    const longGoal = 'g'.repeat(299) + '\u2026';
    const goals = lines([del('a', '01', { args: undefined, input: longGoal }), rep('a', 'Same.', '02'), del('b', '03', { args: undefined, input: longGoal }), rep('b', 'Same.', '04')], { final: true, state: 'succeeded' });
    assert.strictEqual(goals.filter((l) => l.t === 'tool').length, 2, 'a clipped input never folds');
    // Different full goals behind the same clipped input are different calls.
    const twoGoals = lines([del('a', '01', { args: { goal: 'x'.repeat(400) + '1' } }), rep('a', 'Same.', '02'), del('b', '03', { args: { goal: 'x'.repeat(400) + '2' } }), rep('b', 'Same.', '04')], { final: true, state: 'succeeded' });
    assert.strictEqual(twoGoals.filter((l) => l.t === 'tool').length, 2, 'what was asked in full decides');
    // Duplicate: an old callback for a call already answered lands nowhere, not on the call still running.
    const dup = lines([del('a', '01'), rep('a', 'B costs 42.', '02'), del('b', '03'), rep('a', 'B costs 42.', '04')], { final: false });
    assert.deepStrictEqual(shape(dup), { what: ['Price of B', 'Price of B'], results: [[0, 'B costs 42.']] }, 'the repeat does not answer the other call');
}

// Identical calls separated by what the agent said are two tries, not one.
{
    const out = lines([call('same', '02'), result('one', '03'), text('Let me check again.', '04'), call('same', '05'), result('two', '06')], { final: true, state: 'succeeded' });
    assert.strictEqual(out.filter((l) => l.t === 'tool').length, 2);
    assert.strictEqual(out.filter((l) => l.t === 'tool_result').length, 2);
}

// A different tool or input is a different line; a result with no call is dropped.
{
    const out = lines([
        call('a', '02'), { kind: 'output', step: 'tool_call', tool: 'run_tool', input: 'mx', at: at('03') },
        { kind: 'output', step: 'tool_result', tool: 'run_tool', text: 'ok', at: at('05') },
        { kind: 'output', step: 'tool_result', tool: 'ghost', text: 'orphan', at: at('06') },
    ], { final: false });
    assert.deepStrictEqual(out.filter((l) => l.t === 'tool').map((l) => l.name), ['web_search', 'run_tool']);
    assert.strictEqual(out.filter((l) => l.t === 'tool_result').length, 1, 'only the call that exists gets a result');
}

// Time helpers: first event and the span; 0 rather than a made-up clock when the events carry no time.
{
    assert.strictEqual(firstAt([{ at: at('03') }, { at: at('01') }]), Date.parse(at('03')));
    assert.strictEqual(firstAt([]), 0);
    assert.strictEqual(duration([{ at: at('01') }, { at: at('11') }]), 10000);
    assert.strictEqual(duration([{ at: at('01') }]), 0);
    assert.strictEqual(duration([], { durationMs: 2500 }), 2500);
}

// The plan the loop states (Actor v2, stage V2-5): read back exactly, a divider per step in hand, never a repeat.
{
    const stated = (k) => ['Assumptions: under $10; Europe', ...['Find three offers', 'Read the pages', 'Compare them'].map((g, i) => `${i < k ? '\u2713' : i === k ? '\u2192' : '\u00b7'} ${i + 1}. ${g}`)].join('\n');
    assert.deepStrictEqual(plan(stated(1)), { assumptions: ['under $10', 'Europe'], steps: [
        { goal: 'Find three offers', state: 'done' }, { goal: 'Read the pages', state: 'active' }, { goal: 'Compare them', state: 'todo' }] });
    assert.strictEqual(plan('This is a "research" task.'), null, 'the engine\'s own words are not a plan');
    assert.strictEqual(planLine(plan(stated(1))), 'Step 2 of 3 \u00b7 Read the pages');
    assert.strictEqual(planLine(plan(stated(3))), 'Every step of the plan is done');
    const ev = (t, sec) => ({ kind: 'output', step: 'plan', text: t, at: at(sec), agent: 'openvibe-runtime' });
    const out = lines([ev(stated(0), '01'), call('offers', '02'), ev(stated(0), '03'), ev(stated(1), '04'), call('pages', '05'), ev(stated(3), '06')], { final: false });
    assert.deepStrictEqual(out.filter((l) => l.t === 'step').map((l) => l.text), ['Step 1 of 3 \u00b7 Find three offers', 'Step 2 of 3 \u00b7 Read the pages', 'Every step of the plan is done'],
        'one divider per step in hand: the same plan stated twice draws nothing new');
    assert.deepStrictEqual(lines([{ kind: 'output', step: 'plan', text: 'The agent starts with a plan, then works through it.', at: at('01') }]).map((l) => l.text), ['The agent starts with a plan, then works through it.'], 'other plan words stay as they are');
}

// The brain's ledgers and assumptions (stage V2-8 review): labelled one-sentence assumptions, and a final ledger
// that can say done with no next, or stopped with why.
{
    assert.strictEqual(assumingLine(['The price is the US list price']), 'Assuming the price is the US list price.');
    assert.strictEqual(assumingLine(['USD is the unit']), 'Assuming USD is the unit.', 'an acronym keeps its case');
    assert.strictEqual(assumingLine(['The price is high', 'Travel is from Madrid']), 'Assuming the price is high. Travel is from Madrid.', 'one sentence each');
    const done = plan('\u2713 1. x\nTask ledger: given a \u00b7 find b \u00b7 derive c\nProgress: done; not looping; moving; stuck no; next none');
    assert.deepStrictEqual(done.ledger, { given: ['a'], lookup: ['b'], derive: ['c'] });
    assert.strictEqual(done.progress.done, true);
    assert.strictEqual(done.progress.next, null);
    assert.strictEqual(done.progress.stuck, false);
    const stopped = plan('\u2713 1. x\nProgress: not done; not looping; moving; stuck no; stopped its answer failed the check');
    assert.strictEqual(stopped.progress.done, false);
    assert.strictEqual(stopped.progress.stopped, 'its answer failed the check');
}

console.log('task events: all checks passed');
