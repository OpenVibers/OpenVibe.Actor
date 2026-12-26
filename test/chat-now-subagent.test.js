'use strict';
// Plan 126 (live, the Now strip): while a sub-agent works, the chat's "Now" strip names the step it is on, not the
// parent's last step ("Using Sub-agent: …"). Its owner's only; a stopped task never comes back; if the loop cannot say,
// the parent's own step shows as before.
//   node test/chat-now-subagent.test.js
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { liveBoard, stepRecorder } = require('../server/runtime/subagent');
const { createLoop } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');

/** The real loop on a task, whose parent hands a goal to a sub-agent that waits before its first step until let go. */
function realLoop(taskId, goal) {
    const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    const reply = ({ text = '', tools = [] } = {}) => ({ message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
        text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake' });
    let release; const gate = new Promise((r) => { release = r; });
    let reached; const started = new Promise((r) => { reached = r; });
    let parentTurn = 0;
    const models = {
        // A typed card per tier: a capped run sends a call only on a stated price (Actor #859).
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }] }) });
            if (String((req.messages[0] || {}).content || '').includes('You are a sub-agent')) { reached(); await gate; return reply({ text: 'ok' }); }
            return reply(parentTurn++ === 0 ? { tools: [call('d1', 'delegate', { goal })] } : { text: 'Done.' });
        },
    };
    const registry = { definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } }],
        run: async () => ({ text: '', data: null, sources: [] }) };
    const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' }), models, registry, log: { warn() {}, log() {} } });
    const events = [];
    const run = loop.run({ task: 'Compare A and B', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId, mode: 'best', signal: new AbortController().signal,
        emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1 });
    return { loop, events, started, finish: () => { release(); return run; } };
}

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
// Each item carries its task's id (data-ct-panel-row, the Waiting-for-you queue's row key).
const ITEM = /<li class="ct-now-item"[^>]*>[\s\S]*?<\/li>/g;
const stepIn = (item) => ((item || '').match(/<span class="ct-now-step">([\s\S]*?)<\/span>/) || [])[1];

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    const s = t.ctx.s;
    const realWorking = t.ctx.loop.workingSubAgents;
    // The loop's own board, filled the way the loop fills it: opened by the delegate call, fed by the child's recorder.
    const board = liveBoard();
    try {
        const id = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare the price of A and B' }, headers: SAME })).json().id;
        await t.waitFor(id);
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd7', input: 'Price of B' });
        await store.updateTask(s, id, { state: 'running' });
        t.ctx.loop.workingSubAgents = (taskId, n) => board.list(taskId, n);
        const strip = async (as = kim) => {
            const now = await t.get('/chat/now', { as });
            assert.strictEqual(now.status, 200, now.text);
            return (now.text.match(ITEM) || []).filter((li) => li.includes(`/chat/${id}`));
        };

        await check('no sub-agent at work: the parent\'s own last step, as before', async () => {
            const [li] = await strip();
            assert.match(stepIn(li), /^Using Sub-agent/, li);
        });

        const rec = stepRecorder();
        await check('a sub-agent that has not taken a step yet: the strip says it is starting, and on what', async () => {
            board.open(id, 'd7', 'Price of B', null);
            const [li] = await strip();
            assert.strictEqual(stepIn(li), 'Sub-agent starting: Price of B');
        });

        await check('the step the sub-agent is on, from its own recorder, on /chat/now and on the chat page', async () => {
            board.attach(id, 'd7', rec);
            await rec.emit({ step: 'tool_call', tool: 'search_web', call_id: 'k1', args: { query: 'B price' } });
            await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: 'k1', text: '42 dollars' });
            await rec.emit({ step: 'tool_call', tool: 'read_page', call_id: 'k2', args: { url: 'https://shop.example/b' } });
            const title = rec.recent(1).list[0].title;
            assert.ok(title && !/^Using Sub-agent/.test(title), title);
            const [li] = await strip();
            assert.strictEqual(stepIn(li), `Sub-agent: ${title}`);
            assert.ok(!li.includes('42 dollars'), 'never a tool\'s output');
            // Main's cost (plan 247) stays on the same row, after the sub-agent's step.
            assert.match(li, /<span class="ct-now-step">Sub-agent: [^<]*<\/span>\s*<span class="ct-now-cost">\$[\d.]+<span class="ct-now-of"> of \$[\d.]+<\/span><\/span>/, li);
            const page = (await t.get('/chat', { as: kim })).text;
            assert.ok(page.includes(`<span class="ct-now-step">Sub-agent: ${title}</span>`), 'the page\'s first paint says the same');
        });

        await check('two at once: how many, and the step of the newest one at work', async () => {
            const rec2 = stepRecorder();
            board.open(id, 'd8', 'Price of A', rec2);
            const [first] = await strip();
            assert.match(stepIn(first), /^2 sub-agents: /, 'the newest has no step yet: the other one\'s step shows');
            await rec2.emit({ step: 'tool_call', tool: 'search_web', call_id: 'k3', args: { query: 'A price' } });
            const [li] = await strip();
            assert.strictEqual(stepIn(li), `2 sub-agents: ${rec2.recent(1).list[0].title}`);
            board.close(id, 'd8');
        });

        await check('another person\'s strip never shows it', async () => {
            const now = await t.get('/chat/now', { as: bo });
            assert.ok(!now.text.includes(id) && !now.text.includes('Sub-agent'), now.text);
        });

        await check('the loop cannot say: the parent\'s own step shows, and the strip still loads', async () => {
            t.ctx.loop.workingSubAgents = () => { throw new Error('board gone'); };
            const [li] = await strip();
            assert.match(stepIn(li), /^Using Sub-agent/, li);
            t.ctx.loop.workingSubAgents = (taskId, n) => board.list(taskId, n);
        });

        await check('stopped while the board still holds its sub-agent: no row comes back', async () => {
            await store.updateTask(s, id, { state: 'cancelled' });
            assert.strictEqual(board.list(id).length, 1, 'the loop has not let go yet');
            assert.deepStrictEqual(await strip(), []);
            board.close(id, 'd7');
        });

        await check('a credential in the goal the loop holds never shows: the strip says it as its row does', async () => {
            const key = 'sk-abcdefghijklmnopqrstuvwx';
            const id2 = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Log in and read the price of B' }, headers: SAME })).json().id;
            await t.waitFor(id2);
            await store.updateTask(s, id2, { state: 'running' });
            const r = realLoop(id2, `Log in with ${key} and read the price of B`);
            try {
                await r.started;
                t.ctx.loop.workingSubAgents = r.loop.workingSubAgents;
                const row = r.events.find((e) => e.step === 'tool_call' && e.tool === 'delegate');
                assert.ok(row && !row.input.includes(key), 'the stored row has it taken out');
                const now = await t.get('/chat/now', { as: kim });
                const [li] = (now.text.match(ITEM) || []).filter((x) => x.includes(`/chat/${id2}`));
                assert.ok(li && !now.text.includes(key), now.text);
                assert.match(stepIn(li), /^Sub-agent starting: Log in with \[redacted/, li);
            } finally {
                await r.finish();
                t.ctx.loop.workingSubAgents = realWorking;
            }
        });
    } finally {
        t.ctx.loop.workingSubAgents = realWorking;
        await t.close();
    }
    done();
})();
