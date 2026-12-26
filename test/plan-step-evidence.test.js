'use strict';
/**
 * Plan 247: each plan step carries the evidence gathered while it was the step in hand, and the task page shows those
 * items under that step as chips that open the same Evidence fold as the answer's citations.
 *   - the loop: two parallel reads on step 1 and one read on step 2 land on their own steps, in the result's plan;
 *     a three-step plan moves one step per turn, so the middle step keeps its own read;
 *     an interrupted action the person confirms on a resume lands on the step that started it, in the checkpoint too,
 *     and one resumed after the person replaced the steps lands on none of the new ones;
 *     what the check's revision fetches lands on the step in hand (the last); a checkpoint written before step
 *     evidence existed resumes without claiming its earlier items for the step in hand;
 *     the live plan events (#969's "Step 1 found: E1" lines) carry what the linking put on each step, as it runs;
 *   - the page: a finished task shows "Found" chips under each step, only for ids the result's evidence has, escaped;
 *     a task that did not succeed (no Evidence fold to open) shows none.
 */
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const taskEvents = require('../public/js/task-events');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});

// A loop on a scripted model (the planner names three steps), one read-only tool and one acting tool (`act`);
// `checkpoints` keeps what it saves.
const GOALS = ['Read A and B', 'Read C', 'Compare'];
function loopWith(smart, checkpoints = null) {
    let n = 0;
    const models = {
        // A stated card per tier: the run has a budget, and a capped run sends a call only on a stated price.
        resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            const sys = String((req.messages[0] || {}).content || '');
            if (/You read one task before an agent runs it/.test(sys)) return reply({ text: JSON.stringify({ kind: 'answer', deliverable: 'Answer', risk: 'low', ambiguity: 0.1 }) });
            if (/You plan one task/.test(sys)) return reply({ text: JSON.stringify({ assumptions: [], steps: GOALS.map((goal) => ({ goal })) }) });
            const next = smart[Math.min(n++, smart.length - 1)];
            if (next instanceof Error) throw next;
            return reply(next);
        },
    };
    const registry = {
        definitions: () => ['lookup', 'act'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        get: (name) => (name === 'act' ? { name, acts: true } : name === 'lookup' ? { name } : null),
        run: async (name, input) => ({ text: JSON.stringify({ name, input }), data: null, sources: [] }),
    };
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' });
    return createLoop({ config: cfg, models, registry, checkpoints, log: { warn() {}, log() {} }, store: null, stats: null });
}
const runArgs = (extra = {}) => ({
    task: 'Read A, B and C', requester: 'user:usr_01JZ0000000000000000000AAA', taskId: 'tsk_01JZ0000000000000000000AAA',
    mode: 'balanced', signal: undefined, emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, ...extra,
});
// The keys a checkpoint had before plan 247 (server/runtime/checkpoint-state.js snapshot at v4.491.0).
const OLD_KEYS = Object.fromEntries(['v', 'saved_at', 'task', 'mode', 'tier', 'baseTier', 'model', 'family', 'provider', 'calls', 'lastText',
    'dayMessageIds', 'answered', 'acting', 'seen', 'stopped', 'selfReflections', 'fixedTier', 'readOutside', 'work', 'workHeld', 'context',
    'plan', 'messages', 'ledger', 'counts', 'allow', 'tools', 'brain', 'spent'].map((k) => [k, true]));
const checkpointStore = () => {
    const rows = [];
    return { rows, enabled: true, async save({ step, state }) { rows.push({ step, state: JSON.parse(JSON.stringify(state)) }); return step; } };
};

async function loopRun() {
    const loop = loopWith([
        { tools: [call('lookup', { q: 'a' }, 'c1'), call('lookup', { q: 'b' }, 'c2')] },
        { tools: [call('lookup', { q: 'c' }, 'c3')] },
        { text: 'A and B [E1][E2], then C [E3].' },
    ]);
    const out = await loop.run(runArgs());
    await loop.close(out.state);
    return out;
}

(async () => {
    await check('the loop puts each evidence item on the step that was in hand when it was found', async () => {
        const out = await loopRun();
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1', 'E2', 'E3']);
        assert.deepStrictEqual(out.plan.steps.map((s) => s.goal), GOALS);
        assert.deepStrictEqual(out.plan.steps[0].evidence, ['E1', 'E2'], 'both reads of the first turn are step 1\'s');
        assert.deepStrictEqual(out.plan.steps[1].evidence, ['E3'], 'the second turn\'s read is step 2\'s');
        assert.strictEqual(out.plan.steps[2].evidence, undefined, 'the third step found nothing');
    });

    await check('the live plan events say what the linking put on each step, as the run goes (no step evidence set by hand)', async () => {
        const plans = [];
        const loop = loopWith([
            { tools: [call('lookup', { q: 'a' }, 'c1'), call('lookup', { q: 'b' }, 'c2')] },
            { tools: [call('lookup', { q: 'c' }, 'c3')] },
            { text: 'A and B [E1][E2], then C [E3].' },
        ]);
        const out = await loop.run(runArgs({ emit: async (e) => { if (e.step === 'plan') plans.push(e.text); } }));
        await loop.close(out.state);
        const found = plans.map((p) => p.split('\n').filter((l) => /^Step \d+ found:/.test(l)));
        assert.ok(found.some((f) => f.join('|') === 'Step 1 found: E1, E2'), `after the first turn only step 1 has found something: ${JSON.stringify(plans)}`);
        assert.ok(found.some((f) => f.join('|') === 'Step 1 found: E1, E2|Step 2 found: E3'), `then step 2 its own read: ${JSON.stringify(plans)}`);
        const read = taskEvents.plan(plans[plans.length - 1]);
        assert.deepStrictEqual(read.steps.map((st) => st.evidence), [['E1', 'E2'], ['E3'], undefined], 'the page reads them back onto their steps');
        assert.deepStrictEqual(read.steps.map((st) => st.goal), GOALS, 'the goals stay the goals');
    });

    await check('a three-step plan moves on one step per turn: one read each for A, B and C lands on A, B and C', async () => {
        const cps = checkpointStore();
        const loop = loopWith([
            { tools: [call('lookup', { q: 'a' }, 'c1')] },
            { tools: [call('lookup', { q: 'b' }, 'c2')] },
            { tools: [call('lookup', { q: 'c' }, 'c3')] },
            { text: 'A [E1], B [E2], C [E3].' },
        ], cps);
        const out = await loop.run(runArgs());
        await loop.close(out.state);
        assert.deepStrictEqual(out.plan.steps.map((s) => s.evidence), [['E1'], ['E2'], ['E3']], 'the middle step is not skipped');
        // After the first turn the second step is the one in hand, not the third.
        const afterFirst = cps.rows.find((r) => r.step === 1 || (r.state.ledger || []).length === 1);
        assert.ok(afterFirst, 'a checkpoint after the first read');
        assert.deepStrictEqual(afterFirst.state.plan.steps.map((s) => s.state), ['done', 'active', 'pending']);
    });

    await check('what the check\'s revision fetches goes on the step in hand too (the last one), not on none', async () => {
        const loop = loopWith([
            { tools: [call('lookup', { q: 'a' }, 'c1')] },
            { tools: [call('lookup', { q: 'c' }, 'c2')] },
            { text: 'A [E1], C [E2], and D.' },
            { tools: [call('lookup', { q: 'd' }, 'c3')] },
            { text: 'A [E1], C [E2], and D [E3].' },
        ]);
        const out = await loop.run(runArgs());
        const revised = await loop.revise(out, ['D']);
        await loop.close(out.state);
        assert.deepStrictEqual(revised.evidence.map((e) => e.id), ['E1', 'E2', 'E3'], 'the revision read D');
        assert.deepStrictEqual(revised.citations, ['E1', 'E2', 'E3']);
        assert.deepStrictEqual(revised.plan.steps.map((s) => s.evidence), [['E1'], ['E2'], ['E3']], 'E3 is under the last step; its predecessor keeps E2');
    });

    await check('a checkpoint from the release before step evidence: its earlier items go on no step, the new ones on theirs', async () => {
        const cps = checkpointStore();
        const first = loopWith([
            { tools: [call('lookup', { q: 'a' }, 'c1')] },
            { tools: [call('lookup', { q: 'b' }, 'c2')] },
            new Error('the process stopped'),
        ], cps);
        await assert.rejects(first.run(runArgs()), /the process stopped/);
        const saved = cps.rows[cps.rows.length - 1];
        assert.deepStrictEqual(saved.state.plan.steps.map((s) => s.evidence), [['E1'], ['E2'], undefined], 'this release saves the ids with the steps');
        // The previous release wrote the same checkpoint without the ids on the steps (and without anything new).
        const legacy = JSON.parse(JSON.stringify(saved.state));
        legacy.plan.steps.forEach((s) => { delete s.evidence; });
        for (const k of Object.keys(legacy)) if (!(k in OLD_KEYS)) delete legacy[k];
        const second = loopWith([{ tools: [call('lookup', { q: 'c' }, 'c3')] }, { text: 'A [E1], B [E2], C [E3].' }]);
        const out = await second.run(runArgs({ resume: { step: saved.step, state: legacy } }));
        await second.close(out.state);
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1', 'E2', 'E3']);
        const placed = out.plan.steps.flatMap((s) => s.evidence || []);
        assert.deepStrictEqual(placed, ['E3'], 'only what the resumed run found has a step; E1 and E2 are not said to be step 3\'s');
        assert.deepStrictEqual(out.plan.steps[2].evidence, ['E3']);

        // And a checkpoint of this release resumes with its ids where they were.
        const third = loopWith([{ tools: [call('lookup', { q: 'c' }, 'c3')] }, { text: 'A [E1], B [E2], C [E3].' }]);
        const again = await third.run(runArgs({ resume: { step: saved.step, state: saved.state } }));
        await third.close(again.state);
        assert.deepStrictEqual(again.plan.steps.map((s) => s.evidence), [['E1'], ['E2'], ['E3']]);
    });

    await check('an action interrupted on step 1 and confirmed on the resume stays step 1\'s, even when the answer comes next', async () => {
        const cps = checkpointStore();
        const first = loopWith([{ tools: [call('act', { what: 'send' }, 'c1')] }, { text: 'Sent [E1].' }], cps);
        const done1 = await first.run(runArgs());
        await first.close(done1.state);
        // The checkpoint written before the action started: what a restart inside the action resumes from.
        const intent = cps.rows.find((r) => Array.isArray(r.state.acting) && r.state.acting.length);
        assert.ok(intent, 'the acting intent was checkpointed');
        assert.deepStrictEqual(intent.state.plan.steps.map((s) => s.state), ['active', 'pending', 'pending']);
        const resumed = checkpointStore();
        const second = loopWith([{ text: 'Sent [E1].' }], resumed);
        const out = await second.run(runArgs({ resume: { step: intent.step, state: intent.state }, askPerson: async () => 'It happened, go on' }));
        await second.close(out.state);
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1']);
        assert.ok(/person said it happened/.test(out.evidence[0].text), 'the person-confirmed result is E1');
        assert.deepStrictEqual(out.plan.steps.map((s) => s.evidence), [['E1'], undefined, undefined], 'E1 is the first step\'s, not the last');
        const settled = resumed.rows[0];
        assert.ok(settled && Array.isArray(settled.state.acting) && !settled.state.acting.length, 'the resume saved its answered action');
        assert.deepStrictEqual(settled.state.plan.steps[0].evidence, ['E1'], 'the checkpoint after the resume keeps E1 on the first step');
        // Since main's #928 the resumed turn moves the step in hand on; E1 was linked before that, not on step 2.
        assert.deepStrictEqual(settled.state.plan.steps.map((s) => s.state), ['done', 'active', 'pending'], 'the resumed turn moved step 1 on');
    });

    await check('an action resumed after the person replaced the steps gives its evidence to none of the new steps', async () => {
        // Main's rule (#928): a resumed turn asked under steps since replaced moves none of the new steps. Its evidence
        // answers the replaced steps too, so no new step claims it, as on the live run.
        const cps = checkpointStore();
        const first = loopWith([{ tools: [call('act', { what: 'send' }, 'c1')] }, { text: 'Sent [E1].' }], cps);
        const done1 = await first.run(runArgs());
        await first.close(done1.state);
        const intent = cps.rows.find((r) => Array.isArray(r.state.acting) && r.state.acting.length);
        // What persistEdit writes onto that checkpoint when the person edits the steps while the run is stopped.
        const edited = JSON.parse(JSON.stringify(intent.state));
        edited.plan.steps = [{ goal: 'Send it by mail', state: 'active' }, { goal: 'Compare', state: 'pending' }];
        edited.planEdits = (Number(edited.planHeard) || 0) + 1;
        edited.planNote = 'The person changed the steps.';
        edited.stepEvidence = { from: Array.isArray(edited.ledger) ? edited.ledger.length : 0 };
        const resumed = checkpointStore();
        const second = loopWith([{ text: 'Sent [E1].' }], resumed);
        const out = await second.run(runArgs({ resume: { step: intent.step, state: edited }, askPerson: async () => 'It happened, go on' }));
        await second.close(out.state);
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1']);
        assert.deepStrictEqual(out.plan.steps.map((s) => `${s.goal}:${(s.evidence || []).join(',')}`), ['Send it by mail:', 'Compare:'],
            'E1 answers the replaced step, so neither new step claims it');
        const settled = resumed.rows[0];
        assert.deepStrictEqual(settled.state.plan.steps.map((s) => s.state), ['active', 'pending'], 'and no new step moved');
        assert.deepStrictEqual(settled.state.plan.steps.map((s) => s.evidence), [undefined, undefined], 'the checkpoint after the resume agrees');
    });

    const t = await boot();
    const kim = t.network.addUser('kim');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;
    t.providers.state.script = [{ content: 'done' }];
    const created = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare two offers' }, headers: SAME })).json();
    await t.waitFor(created.id);
    const row = await s.db.maybe('SELECT * FROM tasks WHERE id = $1', [created.id]);
    const result = typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
    result.answer = 'A is €4.51 [E1], B is €6.74 [E2].';
    result.evidence = [
        { id: 'E1', tool: 'read_page', input: { url: 'https://a.example/pricing' }, text: 'A · €4.51', sources: [] },
        { id: 'E2', tool: 'search_web', input: { query: 'b price <b>' }, text: 'B · €6.74', sources: [] },
    ];
    result.citations = ['E1', 'E2'];
    result.plan = { assumptions: [], steps: [
        { goal: 'Read A', state: 'done', evidence: ['E1', 'E9'] },
        { goal: 'Find B', state: 'done', evidence: ['E2'] },
        { goal: 'Compare', state: 'done' },
    ] };
    await s.db.query('UPDATE tasks SET result = $2::jsonb WHERE id = $1', [created.id, JSON.stringify(result)]);
    const steps = (text) => {
        const from = text.indexOf('id="plan-steps"');
        return from < 0 ? '' : text.slice(from, text.indexOf('</ol>', from));
    };
    const item = (list, goal) => (list.split('<li').find((li) => li.includes(`>${goal}</span>`)) || '');

    try {
        await check('the task page shows what each step found, as chips that open the evidence', async () => {
            const r = await t.get(`/tasks/${created.id}`, { as: kim });
            assert.strictEqual(r.status, 200);
            const list = steps(r.text);
            assert.ok(list, 'the plan is on the page');
            const a = item(list, 'Read A');
            assert.ok(a.includes('<span class="ps-ev"><span class="ps-ev-k">Found</span>'), 'step 1 says what it found');
            assert.ok(a.includes('<a class="ev" href="#ev-E1" data-ev="E1"'), 'a chip that opens E1 in the Evidence fold');
            assert.ok(!a.includes('E9'), 'an id the result does not have is no chip');
            const b = item(list, 'Find B');
            assert.ok(b.includes('data-ev="E2"') && !b.includes('data-ev="E1"'), 'step 2 has only its own item');
            assert.ok(b.includes('aria-label="Evidence 2: Web search, b price &lt;b&gt;"') || b.includes('aria-label="Evidence 2: Web search, b price &#60;b&#62;"'), 'the chip says what it opens, escaped');
            assert.ok(!item(list, 'Compare').includes('ps-ev'), 'a step that found nothing shows nothing');
            assert.ok(r.text.includes('id="ev-E1"') && r.text.includes('<details class="evidence" id="evidence">'), 'the item the chip opens is on the page');
        });

        await check('a task that did not succeed shows no step chips (there is no Evidence fold to open)', async () => {
            await s.db.query("UPDATE tasks SET state = 'failed' WHERE id = $1", [created.id]);
            const r = await t.get(`/tasks/${created.id}`, { as: kim });
            assert.strictEqual(r.status, 200);
            assert.ok(!steps(r.text).includes('ps-ev'), 'no chips without the evidence they open');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
