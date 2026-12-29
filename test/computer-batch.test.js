'use strict';
/**
 * computer_batch (plan 255, off by default): a few computer steps in one turn, one combined answer, and nothing skipped
 * on the way. The tools are the real registry (runtime/tools/index.js createRegistry) over fixture computer tools, so
 * each step meets the real run rules and approval gate (agents/actions.js stepFor); the gate's answers are a stub.
 *   • off by default: not offered, and a call to it does not run;
 *   • on: offered once, beside computer tools only, and not on a turn that named its tools;
 *   • each step goes through the gate and an acting step is checkpointed with its own mark before it starts; a step
 *     that waits for the person ends the batch and the rest do not run;
 *   • a run rule that denies one step stops the batch there; a step outside the computer tools runs nothing at all;
 *   • a Stop between steps: the next step never starts;
 *   • typed text never reaches an event inside a batch;
 *   • a restart inside a batch asks about that one step; "Run it again" runs only it, through the gate again;
 *   • a fork that takes the batch off, or the switch turned off since, keeps it off on a resume;
 *   • with compact desk tools on (main's plan 255 rule: a computer tool's input only from tool_details), the batch tells
 *     the model to load each step's tool first, on a fresh run and on a resume, and its steps still run;
 *   • a step that failed, or was refused before a restart, backs no claim: its evidence line is an error (plan 258);
 *   • boot recovery (plan AW-06) reads a step's own recorded result: a step whose result the task's log holds is
 *     settled without asking, below the cap and at it; a step with no result is still asked about and named;
 *   • a step the connector's daily count refuses carries main's refusal mark (refused_connector, plan 380);
 *   • a batch that only reads gets no started mark, so a restart inside it asks nobody; one with an acting step does.
 *   node test/computer-batch.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRegistry } = require('../server/runtime/tools');
const { createLoop } = require('../server/runtime/loop');
const store = require('../server/tasks/store');
const { recoveryDetail } = require('../server/runtime/checkpoint-state');
const configLib = require('../server/config');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(name); console.log(`  ✗ ${name}\n      ${(e.stack || e).toString().split('\n').slice(0, 8).join('\n      ')}`); } };

const USER = 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
const TASK = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const MACHINE = 'dev_01JAB2C3D4E5F6G7H8J9K0MNPR';

// Fixture tools with the real names, so the registry and stepFor treat them as the real ones.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-batch-'));
const fixture = (name, acts) => `module.exports = {
    name: '${name}', description: 'fixture ${name}', scope: 'person', ${acts ? 'acts: true,' : ''}
    input: { type: 'object', properties: { machine: { type: 'string' }, action: { type: 'string' }, url: { type: 'string' }, text: { type: 'string' }, path: { type: 'string' } } },
    async run(input) { return globalThis.__batch.run('${name}', input); },
};\n`;
fs.writeFileSync(path.join(dir, 'computer_browser.js'), fixture('computer_browser', true));
fs.writeFileSync(path.join(dir, 'computer_list.js'), fixture('computer_list', false));
fs.writeFileSync(path.join(dir, 'weather_now.js'), fixture('weather_now', false).replace("scope: 'person'", "scope: 'public'"));
const registry = createRegistry({ dir, strict: true, log: { warn() {} } });
// The same computer tool under its real connector (computers), for main's daily-count refusal (plan 380).
const connDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-batch-conn-'));
fs.writeFileSync(path.join(connDir, 'computer_browser.js'), fixture('computer_browser', true).replace("scope: 'person',", "scope: 'person', connector: 'computers',"));
const connRegistry = createRegistry({ dir: connDir, strict: true, log: { warn() {} } });
const onlyWeather = { ...registry, definitions: (ctx) => registry.definitions(ctx).filter((d) => d.function.name === 'weather_now') };

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (x) => ({ message: { role: 'assistant', content: x.text || null, ...(x.tools ? { tool_calls: x.tools } : {}) }, text: x.text || '', toolCalls: x.tools || [], cost_usd: 0.0001, model: 'fake-1', provider: 'fake', usage: { input: 10, output: 10 } });

/** A model that plans, makes the given calls on its first work turns (`later` after the first), then answers. Every work request is kept. */
function fakeModels(firstTurn, later = []) {
    const work = [];
    return {
        work,
        resolve: (tier) => ({ tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true }),
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Do it' }, { goal: 'Answer' }] }) });
            work.push({ tools: (req.tools || []).map((t) => t.function.name), defs: req.tools || [], messages: req.messages.map((m) => ({ ...m })) });
            if (work.length === 1 && firstTurn) return reply({ tools: firstTurn });
            if (work.length > 1 && later[work.length - 2]) return reply({ tools: later[work.length - 2] });
            return reply({ text: 'Done [E1].' });
        },
    };
}

/**
 * The task's event log in memory, read the way the engine's store reads it (store.actionOutcomes, the loop's eventSeq):
 * each event's call id and outcome as the engine keeps them beside the event. `upTo` drops what came after a restart.
 */
function eventLog() {
    const rows = [];
    const db = {
        async value(sql) { return /last_seq/.test(sql) ? rows.length : null; },
        async many(sql, params) {
            if (!/FROM task_events/.test(sql)) return [];
            const ids = new Set(params[1]);
            return rows.filter((r) => (r.step === 'tool_call' || r.step === 'tool_result') && ids.has(r.call_id));
        },
        async one() { return null; },
        async query() { return { rows: [] }; },
    };
    const add = (e) => rows.push({ seq: rows.length + 1, step: e.step, call_id: e.call_id == null ? null : String(e.call_id), outcome: e.outcome == null ? null : e.outcome, is_error: e.is_error ? 'true' : null, text: e.text == null ? null : String(e.text), at: new Date().toISOString() });
    const upTo = (seq) => { const kept = eventLog(); for (const r of rows.slice(0, seq)) kept.rows.push({ ...r }); return kept; };
    return { rows, db, add, upTo };
}

function harness({ env = { ACTOR_COMPUTER_BATCH: '1' }, steps = null, tools = null, later = [], gate = () => ({}), reg = registry, onRun = null, log = null } = {}) {
    const ran = [];
    const asked = [];
    const saves = [];
    const events = [];
    globalThis.__batch = {
        run: async (name, input) => {
            ran.push({ name, input, lastSave: saves.length ? saves[saves.length - 1] : null });
            if (onRun) { const v = await onRun(name, input, ran.length); if (v) return v; }
            return { text: `${name} ${input.action || input.path || ''} ok` };
        },
    };
    const models = fakeModels(tools || (steps ? [call('c1', 'computer_batch', { steps })] : null), later);
    const checkpoints = { enabled: true, save: async ({ state }) => { saves.push(JSON.parse(JSON.stringify(state))); return { ok: true }; } };
    const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ...env }), models, registry: reg, checkpoints, log: { warn() {}, log() {} }, ...(log ? { store: { db: log.db } } : {}) });
    const requestApproval = async (step) => { asked.push(step); return gate(step); };
    const base = { requester: USER, taskId: TASK, mode: 'balanced', emit: async (e) => { events.push(e); if (log) log.add(e); }, meter: async () => {}, budgetLeft: () => 1, requestApproval };
    return { loop, models, ran, asked, saves, events, base };
}

const toolMessage = (models, id) => {
    for (const w of models.work) {
        const m = w.messages.find((x) => x.role === 'tool' && x.tool_call_id === id);
        if (m) return JSON.parse(m.content);
    }
    return null;
};
const read = { tool: 'computer_browser', input: { machine: MACHINE, action: 'read' } };
const open = { tool: 'computer_browser', input: { machine: MACHINE, action: 'open', url: 'https://example.com/' } };
const click = { tool: 'computer_browser', input: { machine: MACHINE, action: 'click', text: 'Next' } };
const list = { tool: 'computer_list', input: { machine: MACHINE, path: '/home' } };

(async () => {
    console.log('computer-batch: computer steps in one turn, each through the gate and its checkpoint');

    await ok('reordered inputs inside a computer batch share the repeat limit', async () => {
        const h = harness({ steps: [
            { tool: 'computer_list', input: { machine: MACHINE, path: '/home' } },
            { tool: 'computer_list', input: { path: '/home', machine: MACHINE } },
            { tool: 'computer_list', input: { machine: MACHINE, path: '/home' } },
        ] });
        await h.loop.run({ ...h.base, task: 'List my folders.' });
        assert.strictEqual(h.ran.length, 2);
        assert.ok(h.events.some((e) => e.is_error && /already called twice/.test(e.text)));
    });

    await ok('off by default: not offered, and a call to it runs nothing', async () => {
        assert.strictEqual(configLib.load({ NODE_ENV: 'test' }).loop.computerBatch, false);
        const h = harness({ env: {}, steps: [read] });
        await h.loop.run({ ...h.base, task: 'Read the page on my computer.' });
        assert.ok(!h.models.work[0].tools.includes('computer_batch'), 'not offered');
        assert.ok(h.models.work[0].tools.includes('computer_browser'));
        assert.deepStrictEqual(h.ran, [], 'nothing ran');
        assert.match(toolMessage(h.models, 'c1').error, /not offered/);
    });

    await ok('on: offered once beside computer tools, never without them, never on a turn that named its tools', async () => {
        const h = harness();
        await h.loop.run({ ...h.base, task: 'Read the page on my computer.' });
        assert.strictEqual(h.models.work[0].tools.filter((n) => n === 'computer_batch').length, 1);
        const none = harness({ reg: onlyWeather });
        await none.loop.run({ ...none.base, task: 'Weather?' });
        assert.ok(!none.models.work[0].tools.includes('computer_batch'), 'no computer tool, no batch');
        const named = harness();
        await named.loop.run({ ...named.base, task: 'Read the page.', allowedTools: ['computer_browser'] });
        assert.deepStrictEqual(named.models.work[0].tools, ['computer_browser'], 'a turn that named its tools is never widened');
    });

    await ok('each step through the gate, an acting step checkpointed with its own mark first; a step that waits ends the batch', async () => {
        const h = harness({
            steps: [read, open, click, list],
            gate: (step) => (/^Click/.test(step.summary) ? { pending: true, id: 'apr_1', url: 'https://openvibe.actor/approvals/apr_1' } : {}),
        });
        await h.loop.run({ ...h.base, task: 'Open the page and click Next on my computer.' });
        assert.deepStrictEqual(h.ran.map((r) => r.input.action), ['read', 'open'], 'click waits for the person; the list after it never runs');
        assert.deepStrictEqual(h.asked.map((s) => s.kind), ['computer.browser', 'computer.browser'], 'read never asks; open and click each ask');
        const mark = h.ran[1].lastSave.acting.find((a) => a.call_id === 'c1');
        assert.strictEqual(mark.batch_step, 2, 'the open step was marked and checkpointed before it ran');
        assert.deepStrictEqual([mark.tool, mark.input.action, mark.batch_done], ['computer_browser', 'open', [1]]);
        const said = JSON.parse(toolMessage(h.models, 'c1').result);
        assert.deepStrictEqual([said.ran, said.of, said.stopped], [2, 4, 'stopped at step 3: steps 4 to 4 did not run']);
        assert.deepStrictEqual(said.steps.map((s) => [s.step, s.ok]), [[1, true], [2, true], [3, false]]);
        assert.match(said.steps[2].result, /approve it first at https:\/\/openvibe\.actor\/approvals\/apr_1/);
        assert.ok(said.steps[0].evidence && said.steps[1].evidence, 'each step is evidence of its own');
        assert.deepStrictEqual(h.events.filter((e) => e.step === 'tool_call').map((e) => [e.tool, e.call_id]),
            [['computer_browser', 'c1.1'], ['computer_browser', 'c1.2'], ['computer_browser', 'c1.3'], ['computer_batch', 'c1']]);
    });

    await ok('a run rule that denies a step stops the batch there; a step outside the computer tools runs nothing', async () => {
        // A rule on the step's input: the tool stays offered, and this one call is denied at the gate.
        const runPolicy = { settings: {}, site: [], person: [{ match: { tool: 'computer_list', args: { path: '/home' } }, decision: 'deny', why: 'no listing /home' }] };
        const ruled = harness({ steps: [read, list, open] });
        await ruled.loop.run({ ...ruled.base, task: 'Look on my computer.', runPolicy });
        assert.deepStrictEqual(ruled.ran.map((r) => r.input.action), ['read'], 'denied at step 2; step 3 never ran');
        const ruledSaid = JSON.parse(toolMessage(ruled.models, 'c1').result);
        assert.match(ruledSaid.stopped, /stopped at step 2: steps 3 to 3 did not run/);
        assert.match(ruledSaid.steps[1].result, /not run: no listing \/home/);
        const outside = harness({ steps: [read, { tool: 'weather_now', input: { place: 'Oslo' } }] });
        await outside.loop.run({ ...outside.base, task: 'Look on my computer.' });
        assert.deepStrictEqual(outside.ran, [], 'one bad step: no step runs');
        assert.match(toolMessage(outside.models, 'c1').result, /weather_now is not one of your computer tools/);
    });

    await ok('a Stop between steps: the next step never starts', async () => {
        const stop = new AbortController();
        const h = harness({ steps: [read, open], onRun: async () => { stop.abort(); } });
        await h.loop.run({ ...h.base, task: 'Open the page on my computer.', signal: stop.signal }).catch(() => null);
        assert.deepStrictEqual(h.ran.map((r) => r.input.action), ['read']);
        assert.strictEqual(h.asked.length, 0, 'the open step was never even asked about');
    });

    await ok('typed text never reaches an event inside a batch', async () => {
        const fill = { tool: 'computer_browser', input: { machine: MACHINE, action: 'fill', selector: '#name', text: 'Ada Lovelace 1815' } };
        const h = harness({ steps: [fill] });
        await h.loop.run({ ...h.base, task: 'Fill in my name on my computer.' });
        assert.strictEqual(h.ran.length, 1);
        assert.ok(!JSON.stringify(h.events).includes('Ada Lovelace'), 'neither the step nor the batch event carries what was typed');
    });

    await ok('a step whose result is a secret shows no preview, artifact or computer state (main\'s #864 event rule)', async () => {
        const h = harness({ steps: [read, list], onRun: async (name) => (name === 'computer_browser'
            ? { text: 'the door code is 4711-ZEBRA', secret: true, artifacts: [{ kind: 'image', name: 'code-4711-ZEBRA.png' }], computer: { title: 'Code 4711-ZEBRA' } }
            : null) });
        await h.loop.run({ ...h.base, task: 'Read the page on my computer.' });
        const step = h.events.find((e) => e.step === 'tool_result' && e.call_id === 'c1.1');
        assert.ok(step, 'the secret step has its own result');
        assert.strictEqual(step.text, '[redacted]');
        assert.strictEqual(step.full_output, '[redacted]');
        assert.strictEqual(step.artifacts, undefined, 'no artifact of a secret result');
        assert.strictEqual(step.computer, undefined, 'no computer state of a secret result');
        assert.ok(!JSON.stringify(h.events).includes('4711-ZEBRA'), 'the secret reaches no event, of the step or the batch');
        assert.ok(h.events.find((e) => e.step === 'tool_result' && e.call_id === 'c1.2'), 'the step after it still ran');
    });

    await ok('a restart inside a batch asks about that step; "Run it again" runs only it, through the gate again', async () => {
        const first = harness({ steps: [read, open, list] });
        await first.loop.run({ ...first.base, task: 'Open the page on my computer.' });
        const saved = first.ran[1].lastSave;   // the checkpoint written just before step 2 started
        for (const [answer, reruns] of [['Run it again', 1], ['It happened, go on', 0]]) {
            const h = harness();
            const cards = [];
            const askPerson = async (card) => { cards.push(card); return answer; };
            await h.loop.run({ ...h.base, task: 'Open the page on my computer.', resume: { state: saved }, askPerson });
            assert.strictEqual(cards.length, 1, 'one card, for the one step that had started');
            assert.match(cards[0].text, /computer browser .*step 2 of a batch; the steps after it did not run/);
            assert.deepStrictEqual(h.ran.map((r) => r.input.action), reruns ? ['open'] : [], `${answer}: only step 2, never the batch`);
            assert.strictEqual(h.asked.length, reruns, `${answer}: the gate asked again for the step that ran`);
            const said = toolMessage(h.models, 'c1');
            assert.match(said.result, reruns ? /Step 2 of the batch \(computer_browser\) was run again/ : /said step 2 of the batch \(computer_browser\) happened/);
            assert.match(said.result, /Step 1 had run before it\. Step 3 of the batch did not run\./, `${answer}: the model learns which steps ran and which did not`);
        }
    });

    await ok('"It happened" for a step of a batch: the model is told the steps after it never ran, not that the batch is done', async () => {
        const first = harness({ steps: [open, click, list] });
        await first.loop.run({ ...first.base, task: 'Open the page and click Next on my computer.' });
        const saved = first.ran[0].lastSave;   // stopped while step 1 (open) ran: click and list never started
        const h = harness();
        await h.loop.run({ ...h.base, task: 'Open the page and click Next on my computer.', resume: { state: saved }, askPerson: async () => 'It happened, go on' });
        assert.deepStrictEqual(h.ran, [], 'nothing runs again');
        const said = toolMessage(h.models, 'c1');
        assert.match(said.result, /said step 1 of the batch \(computer_browser\) happened/);
        assert.match(said.result, /Steps 2 to 3 of the batch did not run/, 'the click and the list are not reported as done');
        const confirmed = h.events.find((e) => e.step === 'tool_result' && /said step 1/.test(e.text || ''));
        assert.strictEqual(confirmed && confirmed.tool, 'computer_browser', 'the confirmed action is the step\'s own tool');
    });

    await ok('long step outputs: where the batch stopped and the failed step\'s words still reach the model', async () => {
        const big = JSON.stringify({ out: 'a "quoted" line '.repeat(120) });
        const six = [1, 2, 3, 4, 5, 6].map((i) => ({ tool: 'computer_list', input: { machine: MACHINE, path: `/p${i}` } }));
        const h = harness({ steps: six, onRun: async (name, input, n) => (n === 6 ? { text: 'disk is gone', isError: true } : { text: big }) });
        await h.loop.run({ ...h.base, task: 'List the folders on my computer.' });
        assert.strictEqual(h.ran.length, 6);
        const said = JSON.parse(toolMessage(h.models, 'c1').result);   // the model's copy must still be whole JSON
        assert.strictEqual(said.stopped, 'stopped at step 6');
        assert.deepStrictEqual(said.steps.map((s) => [s.step, s.ok, Boolean(s.evidence)]), [1, 2, 3, 4, 5, 6].map((n) => [n, n < 6, true]));
        assert.strictEqual(said.steps[5].result, 'disk is gone');
        assert.ok(said.steps[0].result.length > 40, 'each step keeps some of its output');
    });

    await ok('a batch that only reads is not a started action: a restart inside it asks nobody, and the run goes on from the checkpoint it had', async () => {
        // computer_list only reads (no acts flag), as computer_read and computer_screen do. Turn 1 reads directly, turn 2
        // is a batch of two reads: a direct read gets no started mark, and neither does a batch of reads.
        const tmp = { tool: 'computer_list', input: { machine: MACHINE, path: '/tmp' } };
        const docs = { tool: 'computer_list', input: { machine: MACHINE, path: '/home/docs' } };
        const first = harness({ tools: [call('c0', tmp.tool, tmp.input)], later: [[call('c1', 'computer_batch', { steps: [list, docs] })]] });
        await first.loop.run({ ...first.base, task: 'List my folders on my computer.' });
        assert.deepStrictEqual(first.ran.map((r) => r.input.path), ['/tmp', '/home', '/home/docs']);
        assert.deepStrictEqual(first.saves.filter((x) => x.acting && x.acting.length).map((x) => x.acting.map((a) => a.tool)), [], 'no checkpoint marks a read as an action that may have happened');
        // A restart while step 2 of the batch read: the newest checkpoint is the one after turn 1, so the resume asks
        // nobody about an action and goes on from there, as after a direct read.
        const saved = first.ran[2].lastSave;
        assert.ok(saved, 'the checkpoint after turn 1');
        const h = harness();
        const cards = [];
        await h.loop.run({ ...h.base, task: 'List my folders on my computer.', resume: { state: saved }, askPerson: async (card) => { cards.push(card); return 'It happened, go on'; } });
        assert.deepStrictEqual(cards.map((c) => c.text), [], 'no "may or may not have happened" card for a batch that only read');
        assert.ok(!h.events.some((e) => e.step === 'tool_result' && /said it happened|did not run it again/.test(e.text || '')), 'no read is recorded as an action the person confirmed');
        // A batch with an acting step is still marked before it starts, and that step gets its own mark.
        const mixed = harness({ steps: [list, open] });
        await mixed.loop.run({ ...mixed.base, task: 'Open the page on my computer.' });
        const before = mixed.ran[0].lastSave.acting;
        assert.deepStrictEqual(before.map((x) => [x.tool, x.batch_step]), [['computer_batch', undefined]], 'the batch is marked before its first step (a read), since a later step acts');
        assert.deepStrictEqual(mixed.ran[1].lastSave.acting.map((x) => [x.tool, x.batch_step]), [['computer_browser', 2]]);
        // A step that names an acting tool marks the batch even where the batch is refused as a whole later (safe side).
        assert.strictEqual(require('../server/runtime/computer-batch').acts({ steps: [list, { tool: 'computer_browser', input: null }] }, (n) => n === 'computer_browser'), true);
        assert.strictEqual(require('../server/runtime/computer-batch').acts({ steps: 'x' }, () => true), false);
    });

    await ok('a fork that takes computer_batch off does not get it back; a resume keeps it only while the switch is on', async () => {
        const first = harness({ steps: [read] });
        await first.loop.run({ ...first.base, task: 'Read the page on my computer.' });
        // The checkpoint after the batch's turn and before the answer: a resume from it calls the model again.
        const saved = first.saves.find((x) => x.acting.length === 0 && x.messages.some((m) => m.role === 'tool'));
        assert.ok(saved, 'a checkpoint between the batch and the answer');
        const offeredOn = async (env, fork) => {
            const h = harness({ env });
            await h.loop.run({ ...h.base, task: 'Read the page on my computer.', ...(fork ? { fork: { checkpoint: { state: saved }, step: saved.step, change: fork } } : { resume: { state: saved } }) });
            return h.models.work[0].tools;
        };
        assert.ok((await offeredOn(undefined, { kind: 'instruction', instruction: 'Be brief.' })).includes('computer_batch'), 'a fork that changes words keeps it');
        const taken = await offeredOn(undefined, { kind: 'tool', tool: 'computer_batch' });
        assert.ok(!taken.includes('computer_batch') && taken.includes('computer_browser'), 'a fork that took it off: gone, the computer tools stay');
        assert.ok(!(await offeredOn({}, null)).includes('computer_batch'), 'switched off since: a resume does not offer it');
    });

    await ok('a restart after a batch step\'s result was recorded: settled from the log, not asked, not run again (plan AW-06)', async () => {
        const log = eventLog();
        const first = harness({ steps: [read, open, list], log });
        await first.loop.run({ ...first.base, task: 'Open the page on my computer.' });
        const saved = first.ran[1].lastSave;   // the checkpoint written just before step 2 started
        const mark = saved.acting.find((a) => a.call_id === 'c1');
        assert.deepStrictEqual([mark.batch_step, mark.step_call_id], [2, 'c1.2'], 'the mark names the step\'s own call id');
        assert.ok(Number.isInteger(mark.after_seq), 'and where the log stood before the step started');
        const stepResults = first.events.filter((e) => e.step === 'tool_result' && /^c1\./.test(String(e.call_id)));
        assert.deepStrictEqual(stepResults.map((e) => [e.call_id, e.outcome]), [['c1.1', 'done'], ['c1.2', 'done'], ['c1.3', 'done']], 'each step\'s result carries its outcome');
        // Stopped after step 2's result was written and before the next checkpoint: step 2 is known to have happened.
        const at = log.rows.findIndex((r) => r.step === 'tool_result' && r.call_id === 'c1.2') + 1;
        const h = harness({ log: log.upTo(at) });
        const cards = [];
        await h.loop.run({ ...h.base, task: 'Open the page on my computer.', resume: { state: saved }, askPerson: async (card) => { cards.push(card); return 'Run it again'; } });
        assert.strictEqual(cards.length, 0, 'the person is not asked about a step whose result is recorded');
        assert.deepStrictEqual(h.ran, [], 'nothing runs again');
        const said = toolMessage(h.models, 'c1');
        assert.match(said.result, /Step 2 of the batch \(computer_browser\) finished before the restart/);
        assert.match(said.result, /Step 1 had run before it\. Step 3 of the batch did not run\./, 'the batch is not taken as done');
        const settled = h.events.find((e) => e.step === 'tool_result' && e.outcome === 'confirmed');
        assert.deepStrictEqual(settled && [settled.tool, settled.call_id], ['computer_browser', 'c1.2'], 'settled under the step\'s own id');
        // At the cap, boot recovery says the same: the step finished, nothing is in doubt.
        const capped = recoveryDetail('capped', { state: saved, outcomes: await store.actionOutcomes({ db: log.upTo(at).db }, TASK, saved.acting), resumes: 2, max: 2 });
        assert.match(capped, /The action it had started \(computer_browser\) finished and its result is recorded/, capped);
        assert.ok(!/may or may not have happened/.test(capped), capped);
    });

    await ok('a restart inside a batch step with no result: only an earlier step\'s result does not settle it; asked and named', async () => {
        const log = eventLog();
        const first = harness({ steps: [read, open, list], log });
        await first.loop.run({ ...first.base, task: 'Open the page on my computer.' });
        const saved = first.ran[1].lastSave;
        // Stopped while step 2 ran: the log holds step 1's result and nothing of step 2's.
        const at = log.rows.findIndex((r) => r.step === 'tool_result' && r.call_id === 'c1.1') + 1;
        const h = harness({ log: log.upTo(at) });
        const cards = [];
        await h.loop.run({ ...h.base, task: 'Open the page on my computer.', resume: { state: saved }, askPerson: async (card) => { cards.push(card); return 'It happened, go on'; } });
        assert.strictEqual(cards.length, 1, 'asked about step 2');
        assert.match(cards[0].text, /step 2 of a batch/);
        const confirmed = h.events.find((e) => e.step === 'tool_result' && e.outcome === 'confirmed');
        assert.deepStrictEqual(confirmed && confirmed.call_id, 'c1.2', 'the person\'s answer is recorded under the step\'s id, so a later restart sees it settled');
        const capped = recoveryDetail('capped', { state: saved, outcomes: await store.actionOutcomes({ db: log.upTo(at).db }, TASK, saved.acting), resumes: 2, max: 2 });
        assert.match(capped, /An action had started and its result was never recorded \(computer_browser\)/, capped);
    });

    await ok('a batch step that failed, or was refused before a restart, backs no claim: its evidence line is an error (main\'s plan 258)', async () => {
        // A step whose tool failed: its own evidence line carries the error mark, the step that worked does not.
        const failed = harness({ steps: [read, list], onRun: async (name) => (name === 'computer_list' ? { text: 'disk is gone', isError: true } : null) });
        const out = await failed.loop.run({ ...failed.base, task: 'List my folders on my computer.' });
        const said = JSON.parse(toolMessage(failed.models, 'c1').result);
        const line = (id) => out.evidence.find((e) => e.id === id);
        assert.strictEqual(line(said.steps[0].evidence).error, undefined, 'the read that worked backs claims');
        assert.strictEqual(line(said.steps[1].evidence).error, true, 'the step that failed backs none');
        // A step a rule denied: its started mark was saved first, and the log records it refused. A restart then
        // tells the model it did not happen, and that line backs no claim either.
        const runPolicy = { settings: {}, site: [], person: [{ match: { tool: 'computer_browser', args: { action: 'open' } }, decision: 'deny', why: 'no opening pages' }] };
        const log = eventLog();
        const first = harness({ steps: [read, open, list], log });
        await first.loop.run({ ...first.base, task: 'Open the page on my computer.', runPolicy });
        const saved = first.saves.find((x) => x.acting.some((a) => a.call_id === 'c1' && a.batch_step === 2));
        assert.ok(saved, 'step 2 was marked and checkpointed before the gate refused it');
        const at = log.rows.findIndex((r) => r.step === 'tool_result' && r.call_id === 'c1.2') + 1;
        assert.strictEqual(log.rows[at - 1].outcome, 'refused', 'the step\'s result is recorded as refused');
        const h = harness({ log: log.upTo(at) });
        const again = await h.loop.run({ ...h.base, task: 'Open the page on my computer.', resume: { state: saved }, askPerson: async () => 'Run it again' });
        assert.deepStrictEqual(h.ran, [], 'nothing runs again');
        const refused = toolMessage(h.models, 'c1');
        assert.match(refused.error, /Actor refused step 2 of the batch \(computer_browser\) before it ran, so it did not happen\./);
        const item = again.evidence.find((e) => e.id === refused.evidence);
        assert.deepStrictEqual([item.tool, item.error], ['computer_browser', true], 'the step\'s own line, marked an error');
    });

    await ok('with compact desk tools on, the batch says to load each step\'s tool with tool_details first (fresh run and resume)', async () => {
        const both = { ACTOR_COMPUTER_BATCH: '1', ACTOR_DESK_TOOLS_COMPACT: '1' };
        const batchText = (models) => { const d = models.work[0].defs.find((x) => x.function.name === 'computer_batch'); return d ? d.function.description : null; };
        const h = harness({ env: both, steps: [read] });
        await h.loop.run({ ...h.base, task: 'Read the page on my computer.' });
        assert.ok(h.models.work[0].tools.includes('tool_details'), 'compact: tool_details is offered');
        assert.match(batchText(h.models) || '', /call tool_details for each tool a step uses/);
        assert.deepStrictEqual(h.ran.map((r) => r.name), ['computer_browser'], 'its step still runs, through the registry');
        // A resume from that run's checkpoint keeps the same words.
        const saved = h.saves.find((x) => x.acting.length === 0 && x.messages.some((m) => m.role === 'tool'));
        assert.ok(saved, 'a checkpoint between the batch and the answer');
        const again = harness({ env: both });
        await again.loop.run({ ...again.base, task: 'Read the page on my computer.', resume: { state: saved } });
        assert.match(batchText(again.models) || '', /call tool_details for each tool a step uses/, 'resume');
        // Compact off: the batch's own words, nothing about a tool it is not offered.
        const plain = harness();
        await plain.loop.run({ ...plain.base, task: 'Read the page on my computer.' });
        assert.ok(batchText(plain.models) && !/tool_details/.test(batchText(plain.models)));
    });

    await ok('a step the computers connector\'s daily count refuses carries the refusal mark, so the turn shows the calls left (plan 380)', async () => {
        let taken = 0;
        const switches = { off: new Set(), connectors: { computers: { cap: 1 } }, take: async (id) => (id === 'computers' && taken++ < 1 ? { ok: true } : { ok: false, cap: 1 }) };
        const h = harness({ reg: connRegistry, steps: [read, open] });
        await h.loop.run({ ...h.base, task: 'Read and open the page on my computer.', connectorSwitches: switches });
        assert.deepStrictEqual(h.ran.map((r) => r.input.action), ['read'], 'the second step is refused by the count and never runs');
        const second = h.events.find((e) => e.step === 'tool_result' && e.call_id === 'c1.2');
        assert.ok(second && second.is_error, 'step 2 has its own failed result');
        assert.match(String(second.text), /has had all 1 calls of today/);
        assert.strictEqual(second.refused_connector, 'computers', 'the registry\'s refusal is marked on the step\'s own result');
        assert.strictEqual(h.events.find((e) => e.step === 'tool_result' && e.call_id === 'c1.1').refused_connector, undefined, 'a step that ran is not marked');
        assert.deepStrictEqual(require('../server/runtime/connectors').refusedIn(h.events), ['computers'], 'the turn\'s box names the connector');
        const said = JSON.parse(toolMessage(h.models, 'c1').result);
        assert.match(said.stopped, /stopped at step 2/);
    });

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(connDir, { recursive: true, force: true });
    console.log(results.length ? `\n${results.length} failed` : '\nall passed');
    process.exit(results.length ? 1 : 0);
})();
