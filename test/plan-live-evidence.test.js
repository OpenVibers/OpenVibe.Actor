'use strict';
/**
 * Plan 247, the live half: while a task runs, the plan card shows what each step found so far.
 *   - the plan event carries it: planText's evidence lines ("Step 2 found: E3"), last and whole, and the model's own
 *     prompt reads the plan without them; the real loop, resumed with step evidence on its plan, says them in its event;
 *   - task-events.js reads them back onto the steps (an older text has none, an unknown step or id is dropped);
 *   - js/task.js draws them under each step from the live stream, and the page draws them on load while it runs;
 *   - a session's Thought (the runs API and the run view) never shows the bookkeeping line.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createLoop, planText } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');
const taskEvents = require('../public/js/task-events');
const { stepOf } = require('../server/http/runs-api');
const { line } = require('../server/agent-ui/actor');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };
const PLAN = { assumptions: [], steps: [
    { goal: 'Read A and B', state: 'done', evidence: ['E1', 'E2', 'E2', 'bad'] },
    { goal: 'Read C', state: 'active', evidence: ['E3'] },
    { goal: 'Compare', state: 'pending' },
] };

// A loop on a scripted model (three planned steps), one read-only tool; `checkpoints` keeps what it saves.
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});
function loopWith(smart, checkpoints = null) {
    let n = 0;
    const models = {
        // A stated card per tier: the run has a budget, and a capped run sends a call only on a stated price.
        resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            const sys = String((req.messages[0] || {}).content || '');
            if (/You read one task before an agent runs it/.test(sys)) return reply({ text: JSON.stringify({ kind: 'answer', deliverable: 'Answer', risk: 'low', ambiguity: 0.1 }) });
            if (/You plan one task/.test(sys)) return reply({ text: JSON.stringify({ assumptions: [], steps: PLAN.steps.map((s) => ({ goal: s.goal })) }) });
            const next = smart[Math.min(n++, smart.length - 1)];
            if (next instanceof Error) throw next;
            return reply(next);
        },
    };
    const registry = {
        definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } }],
        get: (name) => (name === 'lookup' ? { name } : null),
        run: async (name, input) => ({ text: JSON.stringify({ name, input }), data: null, sources: [] }),
    };
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' });
    return createLoop({ config: cfg, models, registry, checkpoints, log: { warn() {}, log() {} }, store: null, stats: null });
}
const runArgs = (extra = {}) => ({
    task: 'Read A, B and C', requester: 'user:usr_01JZ0000000000000000000AAA', taskId: 'tsk_01JZ0000000000000000000AAA',
    mode: 'balanced', signal: undefined, emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, ...extra,
});

// Just enough DOM for js/task.js's live plan card: elements by id, children, text, attributes.
class Node {
    constructor(tag, doc) { this.tagName = String(tag).toUpperCase(); this.doc = doc; this.childNodes = []; this.attrs = {}; this.dataset = {}; this.className = ''; this.hidden = false; this.text = ''; this.style = {}; }
    get firstChild() { return this.childNodes[0] || null; }
    get lastElementChild() { return this.childNodes.filter((c) => c.tagName !== '#TEXT').pop() || null; }
    get children() { return this.childNodes.filter((c) => c.tagName !== '#TEXT'); }
    get isConnected() { return true; }
    appendChild(c) { this.childNodes.push(c); return c; }
    removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); return c; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.doc.ids[v] = this; }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener() {}
    get textContent() { return this.tagName === '#TEXT' ? this.text : this.text + this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.text = String(v); this.childNodes = []; }
    all(cls) { return this.childNodes.flatMap((c) => [...(String(c.className).split(' ').includes(cls) ? [c] : []), ...c.all(cls)]); }
}
function liveDom() {
    const doc = { ids: {}, documentElement: null, readyState: 'complete', activeElement: null, listeners: {} };
    const make = (tag, id, attrs = {}) => { const n = new Node(tag, doc); if (id) n.setAttribute('id', id); Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v)); return n; };
    doc.documentElement = make('html');
    doc.createElement = (tag) => new Node(tag, doc);
    doc.createTextNode = (t) => { const n = new Node('#text', doc); n.text = String(t); return n; };
    doc.getElementById = (id) => doc.ids[id] || null;
    doc.addEventListener = () => {};
    doc.querySelectorAll = () => [];
    const art = make('article', null, { 'data-task': 'tsk_01JZ0000000000000000000AAA', 'data-open': '1', 'data-last': '4' });
    art.className = 'task state-running';
    doc.querySelector = (sel) => (/^article\.task/.test(sel) ? art : null);
    make('section', 'plan-card').hidden = true;
    make('ol', 'plan-steps');
    make('div', 'attempts');
    return doc;
}

(async () => {
    await check('the plan event says what each step found, last and whole; the model\'s prompt reads the plan as before', async () => {
        const text = planText(PLAN, null, { evidence: true });
        assert.strictEqual(text, '✓ 1. Read A and B\nNow 2. Read C\n· 3. Compare\nStep 1 found: E1, E2\nStep 2 found: E3', 'once each, a bad id left out');
        assert.strictEqual(planText(PLAN, null), '✓ 1. Read A and B\nNow 2. Read C\n· 3. Compare', 'no evidence lines without the option');
        // A plan already at its size limit keeps its ledgers and drops the evidence lines that do not fit, never half an id.
        const long = { assumptions: ['x'.repeat(7915)], steps: PLAN.steps };
        const base = planText(long, null);
        assert.strictEqual(base.length, 7973, 'the plan without its lines');
        const cut = planText(long, null, { evidence: true });
        assert.strictEqual(cut, `${base}\nStep 1 found: E1, E2`, 'step 1\'s line fits (7994), step 2\'s would not (8011)');
        const full = planText({ assumptions: ['x'.repeat(7990)], steps: PLAN.steps }, null, { evidence: true });
        assert.ok(full.length === 8000 && !full.includes('found:'), 'a plan cut at the limit says none');
    });

    await check('the real loop, resumed with step evidence on its plan, says it in its live plan event', async () => {
        const rows = [];
        const cps = { enabled: true, async save({ step, state }) { rows.push({ step, state: JSON.parse(JSON.stringify(state)) }); return step; } };
        const first = loopWith([{ tools: [call('lookup', { q: 'a' }, 'c1')] }, new Error('the process stopped')], cps);
        await assert.rejects(first.run(runArgs()), /the process stopped/);
        const saved = rows[rows.length - 1];
        assert.ok(saved && saved.state.plan.steps.length === 3, 'a checkpoint with the plan');
        saved.state.plan.steps[0].evidence = ['E1'];   // as plan 247's step linking keeps it on the step
        const plans = [];
        const second = loopWith([{ tools: [call('lookup', { q: 'c' }, 'c2')] }, { text: 'A [E1], C [E2].' }]);
        const out = await second.run(runArgs({ resume: { step: saved.step, state: saved.state }, emit: async (e) => { if (e.step === 'plan') plans.push(e.text); } }));
        await second.close(out.state);
        assert.ok(plans.length, 'the resumed run stated its plan');
        assert.ok(plans.some((p) => p.split('\n').includes('Step 1 found: E1')), `a plan event says what step 1 found: ${JSON.stringify(plans)}`);
        const read = taskEvents.plan(plans[plans.length - 1]);
        assert.deepStrictEqual(read.steps[0].evidence, ['E1']);
        assert.strictEqual(read.steps[0].goal, 'Read A and B', 'the goal is the goal');
    });

    await check('task-events.js reads the lines back onto their steps; an older plan text has none', async () => {
        const p = taskEvents.plan('✓ 1. Read A\nNow 2. Read C\nTask ledger: given a · find b · derive c\nStep 1 found: E1, E2, E2, Ex\nStep 9 found: E4\nStep 2 found: x');
        assert.deepStrictEqual(p.steps.map((s) => s.evidence), [['E1', 'E2'], undefined], 'unknown steps and ids are dropped');
        assert.deepStrictEqual(p.ledger.given, ['a'], 'the ledgers still read');
        const old = taskEvents.plan('✓ 1. Read A\nNow 2. Read C');
        assert.ok(old.steps.every((s) => s.evidence === undefined));
    });

    await check('js/task.js draws the chips under each step as the live plan arrives', async () => {
        const doc = liveDom();
        const sources = [];
        class EventSource { constructor(url) { this.url = url; this.on = {}; sources.push(this); } addEventListener(k, f) { this.on[k] = f; } close() {} }
        const win = { EventSource, OpenVibeTaskEvents: taskEvents, addEventListener() {}, innerHeight: 800, location: { hash: '' } };
        const ctx = { window: win, document: doc, EventSource, location: win.location, history: {}, fetch: async () => ({ ok: false }), setTimeout, URLSearchParams, console };
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/task.js'), 'utf8'), ctx);
        const src = sources.find((s) => /\/api\/v1\/tasks\//.test(s.url));
        assert.ok(src && src.on.output, 'the live stream is open');
        src.on.output({ data: JSON.stringify({ kind: 'output', step: 'plan', text: planText(PLAN, null, { evidence: true }) }) });
        const steps = doc.getElementById('plan-steps').children;
        assert.strictEqual(steps.length, 3);
        assert.strictEqual(doc.getElementById('plan-card').hidden, false);
        const chips = (li) => li.all('ev').map((c) => c.textContent);
        assert.deepStrictEqual(steps.map(chips), [['1', '2'], ['3'], []], 'each step its own chips, the last none');
        assert.strictEqual(steps[0].all('ps-ev')[0].textContent, 'Found12');
        assert.ok(steps[0].all('ev').every((c) => c.tagName === 'SPAN' && c.getAttribute('title') === `Evidence ${c.textContent}`), 'marks, not links, while it runs');
        // The next plan replaces the card: what a step found is what the newest event says.
        src.on.output({ data: JSON.stringify({ kind: 'output', step: 'plan', text: '✓ 1. Read A and B\n✓ 2. Read C\nNow 3. Compare\nStep 1 found: E1, E2\nStep 2 found: E3, E4' }) });
        assert.deepStrictEqual(doc.getElementById('plan-steps').children.map(chips), [['1', '2'], ['3', '4'], []]);
    });

    await check('a session\'s Thought and the run view read the plan without the bookkeeping line', async () => {
        const text = '✓ 1. Read A\nNow 2. Read C\nStep 1 found: E1';
        const step = stepOf('tsk_01JZ0000000000000000000AAA', 5, { task_id: 'tsk_01JZ0000000000000000000AAA', seq: 5, kind: 'output', step: 'plan', text });
        assert.ok(step && !JSON.stringify(step).includes('found: E1'), 'the runs API leaves it out');
        assert.strictEqual(line({ kind: 'output', step: 'plan', text }).text, '✓ 1. Read A\nNow 2. Read C');
    });

    const t = await boot();
    const kim = t.network.addUser('kim');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;
    const { appendEvent } = require('../server/tasks/store');
    try {
        await check('a running task\'s page draws what each step found on load, as marks, escaped by the id rule', async () => {
            t.providers.state.script = [{ content: 'done' }];
            const live = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Count to three' }, headers: SAME })).json();
            await t.waitFor(live.id);
            await s.db.query("UPDATE tasks SET state = 'running', result = NULL, finished_at = NULL WHERE id = $1", [live.id]);
            await appendEvent(s, live.id, { kind: 'output', step: 'plan', agent: 'openvibe-runtime', at: new Date().toISOString(),
                text: '✓ 1. Count\nNow 2. Say it\nStep 1 found: E1, E2\nStep 2 found: E3"><b>' });
            const r = await t.get(`/tasks/${live.id}`, { as: kim });
            assert.strictEqual(r.status, 200);
            const from = r.text.indexOf('id="plan-steps"');
            const list = r.text.slice(from, r.text.indexOf('</ol>', from));
            const [one, two] = list.split('<li').slice(1);
            assert.ok(one.includes('<span class="ps-ev"><span class="ps-ev-k">Found</span><span class="ev" title="Evidence 1">1</span><span class="ev" title="Evidence 2">2</span></span>'), one);
            assert.ok(!two.includes('ps-ev') && !list.includes('<b>'), 'an id that is not an id is no chip');
            assert.ok(!list.includes('<a class="ev"'), 'no links while there is no Evidence fold');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
