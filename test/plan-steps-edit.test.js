'use strict';
/**
 * Edit the plan's steps (plan 247): on a running task the person rewrites the steps still to do, with a plain form.
 *   - the steps already done stay; the person's lines become the rest, the first of them in hand;
 *   - the live plan shows the new steps at once, and the run hears them as the person's words;
 *   - only the task's owner, from openvibe.actor itself, while the task runs; an empty list changes nothing;
 *   - the person's latest edit wins, through the queue an early edit waits in, a tool result that was asked for under
 *     the old steps, a final answer written meanwhile, and a checkpoint taken before the run heard it;
 *   - an acknowledged edit is in the checkpoint a restart resumes from, and a turn's results belong to the plan it heard;
 *   - each step is kept as written; the page's steps box keeps what the person typed, focused or not, and a box they
 *     did not change catches up with the plan when it loses focus;
 *   - the form's own POST comes back to the steps form, open, saying what happened.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const taskEvents = require('../public/js/task-events');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');
const { createLoop, editedSteps, queueEdit, planText, MAX_EDITED_STEPS } = require('../server/runtime/loop');

// A run of the one loop against scripted models and tools, each of which can be held open (a gate) so an edit lands
// at an exact moment: during the queue's drain, a model call, a tool call, or between two checkpoints.
const gate = () => { let open; const promise = new Promise((r) => { open = r; }); return { promise, open }; };
const NOTE = /The person edited the plan's remaining steps/;
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});
const lookup = (id) => ({ id, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ q: id }) } });
const PLAN = { kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the facts', 'their sources'], derive: [] }, assumptions: ['a stand-in assumption'], steps: [{ goal: 'Find the facts' }, { goal: 'Answer the person' }] };

function harness({ smart, fast = async () => PLAN, tool = async () => ({ ok: true }), checkpoints = null, stats = null }) {
    const chats = [];
    const events = [];
    const h = { chats, events, onEmit: null, control: { pending: [] } };
    let n = 0;
    const models = {
        // A typed card per tier: a capped run sends a call only on a stated price (Actor #859).
        resolve: (tier) => ({ tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }),
        async chat(req) {
            const sent = { ...req, messages: req.messages.map((m) => ({ ...m })) };
            if (req.tier === 'fast') return reply({ text: JSON.stringify(await fast(sent)) });
            chats.push(sent);
            return reply(await smart(sent, n++));
        },
    };
    const registry = {
        definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'look up', parameters: { type: 'object', properties: {} } } }],
        run: async (name, input) => {
            const out = await tool(input);
            return { text: JSON.stringify(out), data: out, sources: [{ url: `https://example.org/${input.q}`, title: input.q }], ...(out && out.isError ? { isError: true } : {}) };
        },
    };
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    h.loop = createLoop({ config, models, registry, checkpoints, stats, log: { warn() {}, log() {} } });
    h.args = (extra = {}) => ({
        task: 'Find the facts and answer', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ',
        mode: 'balanced', emit: async (e) => { events.push(e); if (h.onEmit) await h.onEmit(e); }, meter: async () => {}, budgetLeft: () => 1,
        control: h.control, ...extra,
    });
    h.goals = () => h.control.plan().steps.map((st) => `${st.state}:${st.goal}`);
    return h;
}
// A checkpoint table in memory: one row per step, the newest step is what a restart resumes from.
function checkpointRows() {
    const rows = new Map();
    return {
        rows,
        enabled: true,
        save: async ({ step, state }) => { rows.set(step, JSON.parse(JSON.stringify(state))); return step; },
        last: () => { const step = Math.max(...rows.keys()); return Number.isFinite(step) ? { step, state: JSON.parse(JSON.stringify(rows.get(step))) } : null; },
    };
}
// The task page's script (public/js/task.js) on a stand-in document: the plan card's steps box and the live stream.
function taskPage() {
    const nodes = new Map();
    const node = (props = {}) => {
        const n = { children: [], dataset: {}, classList: { add() {}, remove() {} }, hidden: false, handlers: {}, ...props };
        n.appendChild = (c) => { n.children.push(c); return c; };
        n.removeChild = (c) => { n.children.splice(n.children.indexOf(c), 1); return c; };
        Object.defineProperty(n, 'firstChild', { get: () => n.children[0] || null });
        n.setAttribute = () => {}; n.getAttribute = () => null;
        n.addEventListener = (type, fn) => { (n.handlers[type] = n.handlers[type] || []).push(fn); };
        return n;
    };
    nodes.set('plan-card', node());
    nodes.set('plan-steps', node());
    nodes.set('attempts', node({ lastElementChild: null }));
    const box = node({ value: 'Do the task', defaultValue: 'Do the task' });
    nodes.set('steps-text', box);
    const attrs = { 'data-task': 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ', 'data-open': '1', 'data-last': '0' };
    const art = node({ className: 'task state-running', getAttribute: (k) => (k in attrs ? attrs[k] : null) });
    const listeners = {};
    const document = {
        readyState: 'complete', activeElement: null,
        documentElement: node(),
        addEventListener() {},
        querySelector: (sel) => (/^article\.task/.test(sel) ? art : null),
        querySelectorAll: () => [],
        getElementById: (id) => nodes.get(id) || null,
        createElement: () => node(),
        createTextNode: (text) => ({ text }),
    };
    class EventSource { constructor() { this.readyState = 1; } addEventListener(type, fn) { listeners[type] = fn; } close() {} }
    const sandbox = { document, EventSource, location: { hash: '' }, history: {}, fetch: async () => ({ ok: false }), setTimeout, OpenVibeTaskEvents: taskEvents, addEventListener() {} };
    sandbox.window = sandbox;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'task.js'), 'utf8'), sandbox);
    const plan = (goals) => listeners.output({ data: JSON.stringify({ step: 'plan', text: planText({ assumptions: [], steps: goals.map((goal, i) => ({ goal, state: i ? 'pending' : 'active' })) }) }) });
    const focus = () => { document.activeElement = box; };
    const blur = () => { document.activeElement = null; (box.handlers.blur || []).forEach((fn) => fn({ type: 'blur', target: box })); };
    return { box, plan, focus, blur };
}

const heard = (chat) => chat.messages.filter((m) => m.role === 'user' && NOTE.test(String(m.content || ''))).map((m) => m.content);

const taskIdOf = (res) => String(res.headers.get('location') || '').split('#')[0].split('/').filter(Boolean).pop();
const SAME = { origin: 'https://openvibe.actor' };

(async () => {
    await check('an empty edit sent before the run is ready is refused, not acknowledged', async () => {
        assert.deepStrictEqual(queueEdit([], { steps: ' \n - \n' }), { ok: false, reason: 'no steps were given' });
        assert.deepStrictEqual(queueEdit([], ';\n;'), { ok: false, reason: 'no assumptions were given' });
        const held = gate();
        const entered = gate();
        const h = harness({ fast: async () => { entered.open(); await held.promise; return PLAN; }, smart: async () => ({ text: 'Done.' }) });
        const running = h.loop.run(h.args());
        await entered.promise;
        const out = await h.control.editSteps('   ');
        assert.strictEqual(out.ok, false, 'the run\'s own queue says the empty edit changed nothing');
        assert.deepStrictEqual(h.control.pending, [], 'and holds nothing for later');
        held.open();
        await running;
    });

    await check('a newer queued edit of a kind replaces the older one: the queue holds the latest intent', async () => {
        const pending = [];
        queueEdit(pending, 'Old assumption');
        queueEdit(pending, { steps: 'Old step' });
        queueEdit(pending, { steps: 'New step' });
        queueEdit(pending, 'New assumption');
        assert.deepStrictEqual(pending, [{ steps: 'New step' }, 'New assumption']);
    });

    // Both orders: the older queued edit applied first is the other kind; the person's newer edit arrives while it drains.
    for (const order of ['assumptions then steps', 'steps then assumptions']) {
        await check(`an older queued edit never lands after a newer one sent while the queue drains (${order})`, async () => {
            const held = gate();
            const entered = gate();
            const h = harness({ fast: async () => { entered.open(); await held.promise; return PLAN; }, smart: async () => ({ text: 'Done.' }) });
            const running = h.loop.run(h.args());
            await entered.promise;
            const replies = [];
            let sent = false;
            if (order === 'assumptions then steps') {
                await h.control.assume('Prices in euros');
                await h.control.editSteps('Old step one\nOld step two');
                h.onEmit = async (e) => {
                    if (e.step === 'plan' && /Prices in euros/.test(e.text) && !sent) { sent = true; replies.push(await h.control.editSteps('New step one\nNew step two')); }
                };
            } else {
                await h.control.editSteps('Only step');
                await h.control.assume('Old assumption');
                h.onEmit = async (e) => {
                    if (e.step === 'plan' && /Only step/.test(e.text) && !sent) { sent = true; replies.push(await h.control.assume('New assumption')); }
                };
            }
            held.open();
            await running;
            assert.strictEqual(replies.length, 1, 'the newer edit was sent mid-drain');
            assert.strictEqual(replies[0].ok, true, 'and acknowledged');
            const plan = h.control.plan();
            if (order === 'assumptions then steps') {
                assert.deepStrictEqual(plan.steps.map((st) => st.goal), ['New step one', 'New step two'], 'the acknowledged edit is the plan');
                const said = heard(h.chats[0]);
                assert.match(said[said.length - 1], /1\. New step one\n2\. New step two$/, 'and the model hears it last');
            } else {
                assert.deepStrictEqual(plan.assumptions, ['New assumption'], 'the acknowledged edit is the plan');
                const edits = h.chats[0].messages.filter((m) => /edited the plan's assumptions/.test(String(m.content || '')));
                assert.match(edits[edits.length - 1].content, /New assumption/, 'and the model hears it last');
            }
        });
    }

    await check('a tool result asked for under the old steps does not mark the person\'s new step done', async () => {
        const inTool = gate();
        const release = gate();
        let atSecondTurn = null;
        const h = harness({
            smart: async (req, n) => {
                if (n === 0) return { tools: [lookup('old')] };
                if (n === 1) { atSecondTurn = h.goals(); return { text: 'Done [E1].' }; }
                return { text: 'Done [E1].' };
            },
            tool: async () => { inTool.open(); await release.promise; return { ok: true }; },
        });
        const running = h.loop.run(h.args());
        await inTool.promise;
        const out = await h.control.editSteps('Search two shops\nCompare the prices');
        assert.strictEqual(out.ok, true);
        release.open();
        await running;
        assert.deepStrictEqual(atSecondTurn, ['active:Search two shops', 'pending:Compare the prices'], 'the old tool result advanced nothing');
        assert.strictEqual(heard(h.chats[1]).length, 1, 'the next turn hears the new steps');
    });

    await check('a final answer written while the steps changed does not end the run: the next turn hears them', async () => {
        const inCall = gate();
        const release = gate();
        const h = harness({
            smart: async (req, n) => {
                if (n === 0) { inCall.open(); await release.promise; return { text: 'An answer to the old plan.' }; }
                return { text: 'An answer to the new plan.' };
            },
        });
        const running = h.loop.run(h.args());
        await inCall.promise;
        assert.strictEqual((await h.control.editSteps('Check the shop first\nThen answer')).ok, true);
        release.open();
        const out = await running;
        assert.strictEqual(h.chats.length, 2, 'one more turn, for the edit');
        assert.match(heard(h.chats[1])[0], /1\. Check the shop first\n2\. Then answer/);
        assert.strictEqual(out.text, 'An answer to the new plan.');
    });

    await check('once the run is answering, a step edit is refused rather than acknowledged and never heard', async () => {
        let answering = false;
        let sent = false;
        const replies = [];
        const h = harness({ smart: async () => { answering = true; return { text: 'Done.' }; } });
        h.onEmit = async (e) => { if (answering && e.step === 'plan' && !sent) { sent = true; replies.push(await h.control.editSteps('Too late')); } };
        await h.loop.run(h.args());
        assert.strictEqual(replies.length, 1, 'an edit was sent while the run answered');
        assert.strictEqual(replies[0].ok, false);
        assert.strictEqual(h.chats.length, 1);
    });

    await check('a checkpoint taken before the run heard a step edit keeps it; one taken after does not say it twice', async () => {
        const saved = [];
        const checkpoints = { enabled: true, save: async ({ state }) => { saved.push(JSON.parse(JSON.stringify(state))); return true; } };
        const inTool = gate();
        const release = gate();
        const h = harness({
            checkpoints,
            smart: async (req, n) => (n < 2 ? { tools: [lookup(`q${n}`)] } : { text: 'Done [E1].' }),
            tool: async (input) => { if (input.q === 'q0') { inTool.open(); await release.promise; } return { ok: true }; },
        });
        const running = h.loop.run(h.args());
        await inTool.promise;
        assert.strictEqual((await h.control.editSteps('Search two shops\nCompare the prices')).ok, true);
        release.open();
        await running;
        const before = saved.find((snap) => snap.planNote);
        assert.ok(before, 'a checkpoint was written while the edit was not yet heard, and it holds it');
        assert.ok(!before.messages.some((m) => NOTE.test(String(m.content || ''))));
        assert.deepStrictEqual(before.plan.steps.map((st) => st.goal), ['Search two shops', 'Compare the prices']);
        const after = saved.find((snap) => snap.messages.some((m) => NOTE.test(String(m.content || ''))) && !snap.answered);
        assert.ok(after, 'a checkpoint after the run heard it');
        assert.strictEqual(after.planNote, null, 'holds it in the messages only');

        for (const [snap, why] of [[before, 'before'], [after, 'after']]) {
            const again = harness({ smart: async () => ({ text: 'Done after the restart.' }) });
            await again.loop.run(again.args({ resume: { state: snap, step: 1 } }));
            assert.strictEqual(heard(again.chats[0]).length, 1, `a restart from the checkpoint ${why} delivery: the model hears the edit once`);
        }
    });

    await check('the page\'s steps box follows the plan until the person changes it, focused or not', async () => {
        const { box, plan, focus, blur } = taskPage();
        plan(['Search two shops', 'Compare the prices']);
        assert.strictEqual(box.value, 'Search two shops\nCompare the prices', 'an untouched box follows the plan');
        focus();
        box.value = 'My own step';
        plan(['Search three shops']);
        assert.strictEqual(box.value, 'My own step', 'not while the person types');
        blur();
        plan(['Search four shops']);
        assert.strictEqual(box.value, 'My own step', 'nor after the box loses focus with their words in it');
        box.value = 'Search two shops\nCompare the prices';
        plan(['Search five shops']);
        assert.strictEqual(box.value, 'Search five shops', 'a box back to what the page put there follows again');
    });

    await check('literal-clean-dirty: a step is kept as written; a clean box catches up on blur, a changed one stays the person\'s', async () => {
        // Literal: the box shows each goal on its own line, so a goal that starts like a list mark goes back unchanged.
        const literal = editedSteps([], '2) Read the 3.5 GHz note\n- -v flag check\n1. Answer\n -\n 3)\n');
        assert.deepStrictEqual(literal.map((st) => st.goal), ['2) Read the 3.5 GHz note', '- -v flag check', '1. Answer'], 'the steps as written; a bare list mark is no step');
        const steps = [{ goal: '2) Compare the two offers', state: 'active' }, { goal: '- Answer with links', state: 'pending' }];
        const again = editedSteps([], steps.map((st) => st.goal).join('\n'));
        assert.deepStrictEqual(again.map((st) => st.goal), steps.map((st) => st.goal), 'sending the box unchanged keeps every goal');

        // Clean: focused but unchanged while the plan moved on, it takes the newest plan once it loses focus.
        const page = taskPage();
        page.plan(['Search two shops', 'Compare the prices']);
        page.focus();
        page.plan(['Search three shops']);
        assert.strictEqual(page.box.value, 'Search two shops\nCompare the prices', 'a focused box is not changed under the cursor');
        page.blur();
        assert.strictEqual(page.box.value, 'Search three shops', 'a clean box takes the newest plan on blur');
        page.plan(['Search four shops']);
        assert.strictEqual(page.box.value, 'Search four shops', 'and goes on following it');

        // Dirty: the person's words stay through a plan change and the blur after it.
        const dirty = taskPage();
        dirty.plan(['Search two shops']);
        dirty.focus();
        dirty.box.value = 'Search two shops\nAsk the person';
        dirty.plan(['Search five shops']);
        dirty.blur();
        assert.strictEqual(dirty.box.value, 'Search two shops\nAsk the person', 'a changed box stays the person\'s on blur');
        dirty.plan(['Search six shops']);
        assert.strictEqual(dirty.box.value, 'Search two shops\nAsk the person', 'and after it');
    });

    // An edit lands at each moment of a turn: while the tier is chosen, during the model call, during its tool. The
    // turn's results, a success or an error, were asked for under the old steps: they mark no new step done and count
    // as no progress or stall on them. The next turn hears the new steps; its own results count.
    for (const moment of ['tier', 'model', 'tool']) {
        for (const outcome of ['ok', 'error']) {
            await check(`tier-model-result-orders: an edit during the ${moment} binds the turn's ${outcome} to the old plan`, async () => {
                const at = gate();
                const release = gate();
                let tierCalls = 0;
                let inDrive = false;
                const seen = [];
                const stats = {
                    tools: async () => [],
                    forModel: async () => {
                        tierCalls += 1;
                        if (moment === 'tier' && tierCalls === 1) { at.open(); await release.promise; }
                        return null;
                    },
                };
                const h = harness({
                    stats,
                    smart: async (req, n) => {
                        inDrive = true;
                        seen.push(h.goals());
                        if (n === 0) {
                            if (moment === 'model') { at.open(); await release.promise; }
                            return { tools: [lookup('old')] };
                        }
                        if (n === 1) return { tools: [lookup('new')] };
                        return { text: 'Done [E1].' };
                    },
                    tool: async (input) => {
                        if (moment === 'tool' && input.q === 'old') { at.open(); await release.promise; }
                        return outcome === 'error' ? { error: 'not found', isError: true } : { ok: true };
                    },
                });
                const running = h.loop.run(h.args());
                await at.promise;
                if (moment === 'tier') assert.strictEqual(inDrive, false, 'the edit lands before the first model call');
                assert.strictEqual((await h.control.editSteps('Search two shops\nCompare the prices')).ok, true);
                release.open();
                await running;
                assert.strictEqual(heard(h.chats[0]).length, 0, 'the first turn was asked under the old steps');
                assert.deepStrictEqual(seen[1], ['active:Search two shops', 'pending:Compare the prices'], 'its result advanced none of the new steps');
                assert.strictEqual(heard(h.chats[1]).length, 1, 'the next turn hears the new steps');
                // The turn that heard them moves them on when it made progress; one whose calls all failed leaves the
                // step in hand (plan steps, #928: only progress moves a step). Either way no replan rewrote them.
                const after = outcome === 'error' ? ['active:Search two shops', 'pending:Compare the prices'] : ['done:Search two shops', 'active:Compare the prices'];
                assert.deepStrictEqual(seen[2], after, 'the turn that heard them moves them on only on progress, and no replan rewrote them');
            });
        }
    }

    await check('stopped: a step edit sent after Stop is refused, not told it is in the plan', async () => {
        const inTool = gate();
        const release = gate();
        const ac = new AbortController();
        const h = harness({
            smart: async (req, n) => (n === 0 ? { tools: [lookup('q0')] } : { text: 'Done [E1].' }),
            tool: async () => { inTool.open(); await release.promise; return { ok: true }; },
        });
        const running = h.loop.run(h.args({ signal: ac.signal })).catch((err) => err);
        await inTool.promise;
        ac.abort('cancelled');
        const before = h.events.length;
        const out = await h.control.editSteps('Search two shops');
        assert.strictEqual(out.ok, false, 'the run is stopping: the edit is refused');
        assert.ok(!h.events.slice(before).some((e) => e.step === 'plan' && /Search two shops/.test(e.text)), 'and no plan with the new steps is shown');
        release.open();
        await running;
    });

    await check('ack-restart: a restart right after an acknowledged step edit resumes with it, once', async () => {
        const table = checkpointRows();
        const inTool = gate();
        const release = gate();
        const h = harness({
            checkpoints: table,
            smart: async (req, n) => (n < 2 ? { tools: [lookup(`q${n}`)] } : { text: 'Done [E1].' }),
            tool: async (input) => { if (input.q === 'q1') { inTool.open(); await release.promise; } return { ok: true }; },
        });
        const running = h.loop.run(h.args({ attempt: 0 }));
        await inTool.promise;
        const before = table.last();
        assert.ok(before && !before.state.planNote, 'a checkpoint was written before the edit');
        assert.strictEqual((await h.control.editSteps('Search two shops\nCompare the prices')).ok, true);
        // The process stops here: the run never reaches its next checkpoint.
        const cut = table.last();
        assert.strictEqual(cut.step, before.step, 'the checkpoint a restart resumes from');
        assert.deepStrictEqual(cut.state.plan.steps.map((st) => `${st.state}:${st.goal}`), ['done:Find the facts', 'active:Search two shops', 'pending:Compare the prices'], 'holds the acknowledged steps, the done one kept');
        assert.match(String(cut.state.planNote), /1\. Search two shops\n2\. Compare the prices$/, 'and the note the model has not heard yet');
        assert.deepStrictEqual(cut.state.messages, before.state.messages, 'the turn in flight is not saved half-done');
        const again = harness({ checkpoints: checkpointRows(), smart: async () => ({ text: 'Done after the restart.' }) });
        await again.loop.run(again.args({ resume: cut }));
        assert.strictEqual(heard(again.chats[0]).length, 1, 'the resumed run hears the edit once');
        assert.deepStrictEqual(again.control.plan().steps.map((st) => st.goal), ['Find the facts', 'Search two shops', 'Compare the prices']);
        release.open();
        await running;
        const final = table.last();
        assert.strictEqual(final.state.messages.filter((m) => NOTE.test(String(m.content || ''))).length, 1, 'the original run\'s later checkpoints say it once');
        assert.strictEqual(final.state.planNote, null);

        // A resumed run edited before its first save: the checkpoint it resumed from takes the edit.
        const table2 = checkpointRows();
        await table2.save({ step: before.step, state: before.state });
        const inCall = gate();
        const hold = gate();
        const resumed = harness({ checkpoints: table2, smart: async () => { inCall.open(); await hold.promise; return { text: 'Done.' }; } });
        const going = resumed.loop.run(resumed.args({ resume: table2.last(), attempt: 1 }));
        await inCall.promise;
        assert.strictEqual((await resumed.control.editSteps('Only the new step')).ok, true);
        const cut2 = table2.last();
        assert.deepStrictEqual(cut2.state.plan.steps.map((st) => st.goal), ['Find the facts', 'Only the new step'], 'a resumed run\'s edit is in its checkpoint too');
        assert.match(String(cut2.state.planNote), /1\. Only the new step$/);
        // The edit is written onto the resume checkpoint as a whole (main's AW-06 owner records too): the read the
        // first attempt finished stays its own, in the edited checkpoint and in the resumed run's later ones.
        const firstRead = (snap) => (snap.seen || []).filter((r) => r.call_id === 'q0').map((r) => `${r.kind}:${r.task_id}:${r.attempt}`);
        assert.deepStrictEqual(firstRead(before.state), ['read:tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ:0'], 'the first attempt\'s checkpoint names who read q0');
        assert.deepStrictEqual(firstRead(cut2.state), firstRead(before.state), 'a step edit on a resumed run keeps who saw each read');
        hold.open();
        await going;
        const after2 = table2.last();
        assert.deepStrictEqual(firstRead(after2.state), firstRead(before.state), 'the resumed attempt does not take the first attempt\'s read');
        assert.strictEqual(after2.state.planEdits, 1, 'and its own later checkpoint keeps the plan revision');
    });

    await check('step evidence: what a replaced step or a turn under the old steps found goes on none of the new steps', async () => {
        // Two reads fill both old steps (the last stays in hand, so it keeps E2); the person edits while the third read
        // runs. E2 was the replaced step's and E3 answers the old steps: only the next read, E4, is the new step's.
        const table = checkpointRows();
        const inTool = gate();
        const release = gate();
        const h = harness({
            checkpoints: table,
            smart: async (req, n) => (n < 4 ? { tools: [lookup(`q${n}`)] } : { text: 'Done [E1][E4].' }),
            tool: async (input) => { if (input.q === 'q2') { inTool.open(); await release.promise; } return { ok: true }; },
        });
        const running = h.loop.run(h.args());
        await inTool.promise;
        const before = table.last();
        assert.deepStrictEqual(before.state.plan.steps.map((st) => st.evidence), [['E1'], ['E2']], 'the old steps kept their reads');
        assert.strictEqual((await h.control.editSteps('Search two shops\nCompare the prices')).ok, true);
        const cut = table.last();
        release.open();
        const out = await running;
        await h.loop.close(out.state);
        assert.deepStrictEqual(out.plan.steps.map((st) => `${st.goal}:${(st.evidence || []).join(',')}`),
            ['Find the facts:E1', 'Search two shops:E4', 'Compare the prices:'], 'the done step keeps E1; E2 and E3 are on no new step');

        // A restart from the checkpoint the edit was written into: its ledger's E2 is the replaced step's too.
        const again = harness({ checkpoints: checkpointRows(), smart: async (req, n) => (n === 0 ? { tools: [lookup('r0')] } : { text: 'Done [E3].' }) });
        const resumed = await again.loop.run(again.args({ resume: cut }));
        await again.loop.close(resumed.state);
        assert.deepStrictEqual(resumed.plan.steps.map((st) => `${st.goal}:${(st.evidence || []).join(',')}`),
            ['Find the facts:E1', 'Search two shops:E3', 'Compare the prices:'], 'the resumed run gives the new step only its own read');
    });

    const t = await boot();
    try {
        const bea = t.network.addUser('bea');
        const cy = t.network.addUser('cy');
        const s = t.ctx.s;

        await check('an edit keeps the done steps, takes the person\'s lines for the rest, and caps them', async () => {
            const steps = [{ goal: 'Read the page', state: 'done' }, { goal: 'Compare', state: 'active' }, { goal: 'Answer', state: 'pending' }];
            const out = editedSteps(steps, 'Check the shop\n\nCompare prices\n  ');
            assert.deepStrictEqual(out, [
                { goal: 'Read the page', state: 'done' },
                { goal: 'Check the shop', state: 'active' },
                { goal: 'Compare prices', state: 'pending' },
            ]);
            assert.strictEqual(editedSteps(steps, ' \n \n'), null, 'an empty list is not an edit');
            const many = editedSteps([], Array.from({ length: 10 }, (_, i) => `Step ${i}`).join('\n'));
            assert.strictEqual(many.length, MAX_EDITED_STEPS, 'the list is bounded');
        });

        await check('the live plan\'s steps form changes the steps still to do in the same run', async () => {
            t.providers.state.understand = null;
            t.providers.state.runtime = 'hang';
            const created = await t.get('/tasks', { as: bea, form: { task: 'Find three offers under ten euros', mode: 'balanced' }, headers: SAME });
            const id = taskIdOf(created);
            await t.waitFor(id, ['running']);
            let planned = false;
            for (const until = Date.now() + 60000; !planned && Date.now() < until;) {
                planned = (await store.eventsAfter(s, id, 0)).some((e) => e.step === 'plan' && taskEvents.plan(e.text));
                if (!planned) await new Promise((r) => setTimeout(r, 50));
            }
            assert.ok(planned, 'the live plan is visible before it is edited');
            const page = await t.get(`/tasks/${id}`, { as: bea });
            assert.match(page.text, new RegExp(`action="/tasks/${id}/steps"`), 'the live plan has a steps form');
            assert.match(page.text, /<textarea id="steps-text" name="steps"[^>]*>Do the task<\/textarea>/, 'it holds the steps still to do');

            const foreign = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Other' }, headers: { origin: 'https://evil.example' } });
            assert.strictEqual(foreign.status, 403, 'only from openvibe.actor itself');
            const other = await t.get(`/tasks/${id}/steps`, { as: cy, form: { steps: 'Other' }, headers: SAME });
            assert.strictEqual(other.status, 404, 'only the task\'s owner');
            // native-post-stays-on-details: the form's own POST (no script) comes back to the steps form, open, with
            // what happened said inside it.
            const inForm = (text) => (text.match(/<details class="steps-edit" id="steps-edit"( open)?>\n<summary>Change the steps<\/summary>\n([\s\S]*?)<form method="post" action="\/tasks\/[^"]+\/steps"/) || []);
            const empty = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: '  ' }, headers: SAME });
            assert.strictEqual(empty.headers.get('location'), `/tasks/${id}?steps=empty#steps-edit`, 'an empty list is refused, back on the steps form');
            const refused = await t.get(String(empty.headers.get('location')).replace(/#.*$/, ''), { as: bea });
            const [, openRefused, saidRefused] = inForm(refused.text);
            assert.strictEqual(openRefused, ' open', 'the steps form is open');
            assert.match(String(saidRefused), /class="notice warn"[^>]*>Those steps could not be changed: write at least one step\./, 'and says why inside it');
            assert.strictEqual((refused.text.match(/Those steps could not be changed/g) || []).length, 1, 'once');
            const plain = await t.get(`/tasks/${id}`, { as: bea });
            assert.strictEqual(inForm(plain.text)[1], undefined, 'a plain visit keeps the form folded');

            const edited = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Search two shops\nCompare the prices\nAnswer with links' }, headers: SAME });
            assert.strictEqual(edited.status, 303);
            const took = String(edited.headers.get('location'));
            assert.match(took, new RegExp(`^/tasks/${id}\\?steps=(done|queued)#steps-edit$`), 'the running plan accepts the edit, and says whether it is taken or waiting');
            const [, openTook, saidTook] = inForm((await t.get(took.replace(/#.*$/, ''), { as: bea })).text);
            assert.strictEqual(openTook, ' open');
            assert.match(String(saidTook), /steps=done/.test(took) ? /Your steps are in the plan/ : /Your steps are waiting for the agent/);
            let plan = null;
            for (const until = Date.now() + 30000; !plan && Date.now() < until;) {
                const events = await store.eventsAfter(s, id, 0);
                const last = [...events].reverse().find((e) => e.step === 'plan' && taskEvents.plan(e.text));
                const p = last ? taskEvents.plan(last.text) : null;
                if (p && p.steps.some((st) => st.goal === 'Search two shops')) plan = p;
                else await new Promise((r) => setTimeout(r, 50));
            }
            assert.ok(plan, 'the new steps are in the live plan');
            assert.deepStrictEqual(plan.steps.map((st) => st.goal), ['Search two shops', 'Compare the prices', 'Answer with links']);
            assert.strictEqual(plan.steps[0].state, 'active', 'the first new step is in hand');
            const after = await t.get(`/tasks/${id}`, { as: bea });
            assert.match(after.text, /<textarea id="steps-text" name="steps"[^>]*>Search two shops\nCompare the prices\nAnswer with links<\/textarea>/);

            await t.get(`/tasks/${id}/cancel`, { as: bea, form: { cancel: '1' }, headers: SAME });
            await t.waitFor(id);
            const gone = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Too late' }, headers: SAME });
            assert.strictEqual(gone.headers.get('location'), `/tasks/${id}`, 'a finished task\'s plan is not edited');
            const closed = await t.get(`/tasks/${id}`, { as: bea });
            assert.ok(!closed.text.includes('id="steps-text"'), 'and its page has no steps form');
        });

        await check('stopped-page: an edit posted after Stop, while the run is still winding down, is refused on both plan forms', async () => {
            // The run is held in a step that does not hear the abort (here the attachments read, before the loop is
            // ready, where edits queue): Stop has been asked, the row is still open, and the plan forms still post.
            const inputs = require('../server/tasks/inputs');
            const forRun = inputs.forRun;
            const entered = gate();
            const held = gate();
            inputs.forRun = async () => { entered.open(); await held.promise; return []; };
            try {
                t.providers.state.understand = null;
                t.providers.state.runtime = 'hang';
                const created = await t.get('/tasks', { as: bea, form: { task: 'Find two offers under five euros', mode: 'balanced' }, headers: SAME });
                const id = taskIdOf(created);
                await entered.promise;
                await t.ctx.engine.cancel(id, bea.sub || null);
                const row = await store.getTask(s, id);
                assert.ok(['running', 'queued'].includes(row.state), 'the task is still winding down');
                const steps = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Search two shops' }, headers: SAME });
                assert.strictEqual(steps.headers.get('location'), `/tasks/${id}?steps=gone#steps-edit`, 'the step edit is refused, not said to be waiting');
                const assumed = await t.get(`/tasks/${id}/assumptions`, { as: bea, form: { assumptions: 'Prices in euros' }, headers: SAME });
                assert.match(String(assumed.headers.get('location')), /\?assume=gone#plan-card$/, 'and so is an assumption edit');
            } finally {
                held.open();
                inputs.forRun = forRun;
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
