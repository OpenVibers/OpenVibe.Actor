'use strict';
// Plan 126 (live): a sub-agent's steps show while it works, and a task stopped in the middle of one keeps what it did.
//   - the delegate's row goes up when the sub-agent starts, and the loop knows its steps as they happen;
//   - the owner's running card shows them under that row, marked so the page reads the card again; a reader never;
//   - stopped half way, its result is written before the run ends: "stopped", with the steps it took so far.
//   node test/subagent-live-steps.test.js
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { createLoop } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');

const TASK = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const ROW = /<li class="ovt-w-[a-z]+[^"]*"[^>]*>[\s\S]*?<\/li>/g;

let seq = 0;
const call = (name, args) => ({ id: `c${++seq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});
const isChild = (req) => String((req.messages[0] || {}).content || '').includes('You are a sub-agent');

/** A "best" run whose sub-agent looks one thing up, then waits on a second read until the task is stopped. */
function stoppable() {
    let childTurn = 0;
    let parentTurn = 0;
    let reached;
    const waiting = new Promise((resolve) => { reached = resolve; });
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.signal && req.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }, { goal: 'Answer' }] }) });
            if (isChild(req)) return reply(childTurn++ === 0 ? { tools: [call('lookup', { query: 'B price' })] } : { tools: [call('fetch', { query: 'B shop' })] });
            return reply(parentTurn++ === 0 ? { tools: [call('delegate', { goal: 'Price of B' })] } : { text: 'Done.' });
        },
    };
    const registry = {
        definitions: () => ['lookup', 'fetch'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        run: async (name, input, ctx) => {
            if (name === 'lookup') return { text: '42', data: null, sources: [] };
            reached();
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
            throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
        },
    };
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const loop = createLoop({ config, models, registry, log: { warn() {}, log() {} } });
    const ac = new AbortController();
    const events = [];
    const run = loop.run({ task: 'Compare A and B', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: TASK, mode: 'best', signal: ac.signal,
        emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1 });
    return { loop, ac, events, run, waiting };
}

/**
 * A run whose sub-agent is stopped during a real HTTP request: fetch then rejects with the signal's reason, the plain
 * string 'cancelled', and the registry passes it on as it is (runtime/tools/index.js: an aborted run rethrows).
 */
function stoppedInFetch(url) {
    let childTurn = 0;
    let parentTurn = 0;
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.signal && req.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }, { goal: 'Answer' }] }) });
            if (isChild(req)) return reply(childTurn++ === 0 ? { tools: [call('lookup', { query: 'B price' })] } : { tools: [call('fetch', { query: 'B shop' })] });
            return reply(parentTurn++ === 0 ? { tools: [call('delegate', { goal: 'Price of B' })] } : { text: 'Done.' });
        },
    };
    const registry = {
        definitions: () => ['lookup', 'fetch'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        run: async (name, input, ctx) => {
            if (name === 'lookup') return { text: '42', data: null, sources: [] };
            const res = await fetch(url, { signal: ctx.signal });
            return { text: await res.text(), data: null, sources: [] };
        },
    };
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const loop = createLoop({ config, models, registry, log: { warn() {}, log() {} } });
    const ac = new AbortController();
    const events = [];
    const run = loop.run({ task: 'Compare A and B', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: TASK, mode: 'best', signal: ac.signal,
        emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1 });
    return { ac, events, run };
}

/** A run whose one turn reads a page (it waits until the task is stopped) beside a sub-agent that finishes first. */
function finishedBesideARead() {
    let childTurn = 0;
    let parentTurn = 0;
    let finished;
    const childDone = new Promise((resolve) => { finished = resolve; });
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.signal && req.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }, { goal: 'Answer' }] }) });
            if (isChild(req)) return reply(childTurn++ === 0 ? { tools: [call('lookup', { query: 'B price' })] } : { text: 'B costs 42 [E1].' });
            return reply(parentTurn++ === 0 ? { tools: [call('fetch', { query: 'A shop' }), call('delegate', { goal: 'Price of B' })] } : { text: 'Done.' });
        },
    };
    const registry = {
        definitions: () => ['lookup', 'fetch'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        run: async (name, input, ctx) => {
            if (name === 'lookup') return { text: '42', data: null, sources: [] };
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
            throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
        },
    };
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const loop = createLoop({ config, models, registry, log: { warn() {}, log() {} } });
    const ac = new AbortController();
    const events = [];
    const run = loop.run({ task: 'Compare A and B', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: TASK, mode: 'best', signal: ac.signal,
        emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1,
        assign: async () => ({ id: 'asg_child' }), closeAssignment: async (id, how) => { if (how === 'succeeded') finished(); } });
    return { ac, events, run, childDone };
}

/**
 * A run whose sub-agent makes two reads in one model turn: the lookup comes back, the fetch waits until the task is
 * stopped. Both run side by side in one batch.
 */
function twoReadsInOneTurn() {
    let parentTurn = 0;
    let reached;
    const waiting = new Promise((resolve) => { reached = resolve; });
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.signal && req.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }, { goal: 'Answer' }] }) });
            if (isChild(req)) return reply({ tools: [call('lookup', { query: 'B price' }), call('fetch', { query: 'B shop' })] });
            return reply(parentTurn++ === 0 ? { tools: [call('delegate', { goal: 'Price of B' })] } : { text: 'Done.' });
        },
    };
    const registry = {
        definitions: () => ['lookup', 'fetch'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        run: async (name, input, ctx) => {
            if (name === 'lookup') return { text: '42', data: null, sources: [] };
            reached();
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
            throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
        },
    };
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const loop = createLoop({ config, models, registry, log: { warn() {}, log() {} } });
    const ac = new AbortController();
    const events = [];
    const run = loop.run({ task: 'Compare A and B', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: TASK, mode: 'best', signal: ac.signal,
        emit: async (e) => { events.push(e); }, meter: async () => {}, budgetLeft: () => 1 });
    return { loop, ac, events, run, waiting };
}

/** A run whose one turn hands a part to a sub-agent that finishes, then takes an action that rejects. */
function delegateThenFailedAction() {
    let childTurn = 0;
    let parentTurn = 0;
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }, { goal: 'Answer' }] }) });
            if (isChild(req)) return reply(childTurn++ === 0 ? { tools: [call('lookup', { query: 'B price' })] } : { text: 'B costs 42 [E1].' });
            return reply(parentTurn++ === 0 ? { tools: [call('delegate', { goal: 'Price of B' }), call('send_note', { to: 'shop' })] } : { text: 'Done.' });
        },
    };
    const registry = {
        definitions: () => ['lookup', 'send_note'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        get: (name) => (name === 'send_note' ? { name, acts: true } : name === 'lookup' ? { name } : null),
        run: async (name) => {
            if (name === 'lookup') return { text: '42', data: null, sources: [] };
            throw Object.assign(new Error('the mail service is down'), { code: 'actor.tool.failed' });
        },
    };
    const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const loop = createLoop({ config, models, registry, log: { warn() {}, log() {} } });
    const events = [];
    let hook = () => {};
    const run = loop.run({ task: 'Compare A and B', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: TASK, mode: 'best',
        emit: async (e) => { events.push(e); hook(e); }, meter: async () => {}, budgetLeft: () => 1 });
    return { loop, events, run, onEmit: (fn) => { hook = fn; } };
}

(async () => {
    await check('two reads side by side in one sub-agent turn: the one that came back keeps its mark when the other is stopped', async () => {
        const r = twoReadsInOneTurn();
        await r.waiting;
        await new Promise((resolve) => setImmediate(resolve));   // one turn of the event loop: the lookup's own chain settles
        assert.deepStrictEqual(r.loop.workingSubAgents(TASK)[0].steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true], ['Fetched B shop', null]],
            'the lookup is marked done as it settles, while the fetch beside it still runs');
        r.ac.abort('cancelled');
        await r.run.then(() => null, () => null);
        const res = r.events.find((e) => e.tool === 'delegate' && e.step === 'tool_result');
        assert.ok(res, 'the delegate has its result');
        assert.strictEqual(res.text, 'Sub-agent: stopped before it finished.');
        assert.deepStrictEqual(res.sub_steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true], ['Fetched B shop', null]], 'the done read stays done; the cut-off one is not known');
    });

    await check('a sub-agent that finished keeps its whole report when a later action of the same turn rejects', async () => {
        const r = delegateThenFailedAction();
        const thrown = await r.run.then(() => null, (e) => e);
        assert.ok(thrown && /mail service is down/.test(thrown.message), String(thrown));
        const row = r.events.filter((e) => e.tool === 'delegate');
        assert.deepStrictEqual(row.map((e) => e.step), ['tool_call', 'tool_result'], 'its result is written, not only its call');
        assert.strictEqual(row[1].call_id, row[0].call_id);
        assert.ok(!row[1].is_error, 'it did finish');
        assert.ok(/^Sub-agent: 1 step, 1 finding\. B costs 42/.test(row[1].text), row[1].text);
        assert.deepStrictEqual(row[1].sub_steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true]]);
    });

    await check('the loop knows a sub-agent\'s steps while it works, and its row is up before it ends', async () => {
        const r = stoppable();
        await r.waiting;
        const now = r.loop.workingSubAgents(TASK);
        assert.strictEqual(now.length, 1, JSON.stringify(now));
        assert.strictEqual(now[0].goal, 'Price of B');
        assert.ok(now[0].call_id, 'it names its delegate call');
        assert.deepStrictEqual(now[0].steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true], ['Fetched B shop', null]], 'one done, one still running');
        const row = r.events.filter((e) => e.tool === 'delegate');
        assert.deepStrictEqual(row.map((e) => e.step), ['tool_call'], 'the delegate row is up, with no result yet');
        assert.strictEqual(row[0].call_id, now[0].call_id);
        r.ac.abort('cancelled');
        await r.run.catch(() => null);
        assert.deepStrictEqual(r.loop.workingSubAgents(TASK), [], 'gone once it ends');
    });

    await check('the loop holds a sub-agent as at work from before its row goes up until its result is written', async () => {
        const r = delegateThenFailedAction();
        const seen = [];
        r.onEmit((e) => { if (e.tool === 'delegate') seen.push([e.step, r.loop.workingSubAgents(TASK).map((w) => w.call_id)]); });
        await r.run.then(() => null, () => null);
        assert.strictEqual(seen.length, 2, JSON.stringify(seen));
        const [[callStep, atCall], [resultStep, atResult]] = seen;
        assert.strictEqual(callStep, 'tool_call');
        assert.strictEqual(resultStep, 'tool_result');
        const callId = r.events.find((e) => e.tool === 'delegate').call_id;
        assert.deepStrictEqual(atCall, [callId], 'held when its row goes up, so the card is never told a live row is not at work');
        assert.deepStrictEqual(atResult, [callId], 'still held while its result is written');
        assert.deepStrictEqual(r.loop.workingSubAgents(TASK), [], 'and let go after');
    });

    await check('stopped in the middle of a sub-agent: its result says so and keeps the steps it took', async () => {
        const r = stoppable();
        await r.waiting;
        r.ac.abort('cancelled');
        await r.run.then(() => null, () => null);
        const row = r.events.filter((e) => e.tool === 'delegate');
        assert.deepStrictEqual(row.map((e) => e.step), ['tool_call', 'tool_result'], 'written before the run ended');
        const res = row[1];
        assert.strictEqual(res.call_id, row[0].call_id, 'on its own call');
        assert.strictEqual(res.is_error, true);
        assert.strictEqual(res.text, 'Sub-agent: stopped before it finished.');
        assert.deepStrictEqual(res.sub_steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true], ['Fetched B shop', null]], 'the done step and the one cut off, never a success');
        assert.ok(!JSON.stringify(res).includes('42'), 'never a tool\'s output');
    });

    await check('stopped during a sub-agent\'s HTTP request: its result is still written, with the steps it took', async () => {
        const http = require('http');
        let reached;
        const asked = new Promise((resolve) => { reached = resolve; });
        const slow = http.createServer(() => reached()).listen(0, '127.0.0.1');
        await new Promise((resolve) => slow.once('listening', resolve));
        try {
            const r = stoppedInFetch(`http://127.0.0.1:${slow.address().port}/`);
            await asked;
            r.ac.abort('cancelled');   // what engine.cancel does: the reason is a string
            const thrown = await r.run.then(() => null, (e) => e);
            assert.strictEqual(thrown, 'cancelled', 'fetch rejects with the signal\'s own reason');
            const row = r.events.filter((e) => e.tool === 'delegate');
            assert.deepStrictEqual(row.map((e) => e.step), ['tool_call', 'tool_result'], 'its row has its result');
            assert.strictEqual(row[1].text, 'Sub-agent: stopped before it finished.');
            assert.deepStrictEqual(row[1].sub_steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true], ['Fetched B shop', null]]);
        } finally {
            slow.closeAllConnections();
            slow.close();
        }
    });

    await check('a sub-agent that finished before its batch was stopped keeps its result and its steps', async () => {
        const r = finishedBesideARead();
        await r.childDone;
        r.ac.abort('cancelled');
        await r.run.then(() => null, () => null);
        const row = r.events.filter((e) => e.tool === 'delegate');
        assert.deepStrictEqual(row.map((e) => e.step), ['tool_call', 'tool_result'], 'its row has its result');
        assert.ok(!row[1].is_error, 'it did finish');
        assert.ok(/^Sub-agent: 1 step, 1 finding\./.test(row[1].text), row[1].text);
        assert.deepStrictEqual(row[1].sub_steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true]]);
    });

    const t = await boot();
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    const s = t.ctx.s;
    const share = (pathname, o = {}) => t.get(pathname, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
    const realWorking = t.ctx.loop.workingSubAgents;
    try {
        const id = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare the price of A and B' }, headers: SAME })).json().id;
        await t.waitFor(id);
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd7', input: 'Price of B' });
        await store.updateTask(s, id, { state: 'running' });
        const live = (taskId) => (taskId === id ? [{ call_id: 'd7', goal: 'Price of B', steps: {
            list: [{ title: 'Searched the web for B price', full: 'Searched the web for B price', ok: true }, { title: 'Read shop.example', full: 'Read shop.example', ok: null }], before: 2 } }] : []);

        await check('before the sub-agent\'s first step, the owner\'s card is already marked to be read again', async () => {
            t.ctx.loop.workingSubAgents = (taskId) => (taskId === id ? [{ call_id: 'd7', goal: 'Price of B', steps: { list: [], before: 0 } }] : []);
            const card = (await t.get(`/chat/turn/${id}`, { as: kim })).text;
            const row = (card.match(ROW) || []).find((r) => /Price of B/.test(r));
            assert.ok(row, card);
            assert.match(row, /^<li class="ovt-w-tool is-run" data-ct-sub-live>/, 'the unanswered delegate row itself is live');
            assert.match(card, /<article class="ovt-card ct-run" data-ct-run="[^"]+" data-ct-sub-live>/, 'and so is the card');
        });

        await check('a delegate row the loop does not hold (left by a process that died while it worked) is not drawn as at work', async () => {
            // The task was resumed after a crash: its old delegate row has no result, and no sub-agent works for it now.
            t.ctx.loop.workingSubAgents = () => [];
            const card = (await t.get(`/chat/turn/${id}`, { as: kim })).text;
            const row = (card.match(ROW) || []).find((r) => /Price of B/.test(r));
            assert.ok(row, card);
            assert.ok(!card.includes('data-ct-sub-live'), `the page is not told to read the card every two seconds: ${card}`);
            assert.ok(!/is-run|ovt-dot/.test(row), `no running mark: ${row}`);
        });

        await check('the owner\'s running card shows the sub-agent\'s newest steps under its row, as they happen', async () => {
            t.ctx.loop.workingSubAgents = live;
            const card = (await t.get(`/chat/turn/${id}`, { as: kim })).text;
            const rows = card.match(ROW) || [];
            const at = rows.findIndex((r) => /Price of B/.test(r));
            assert.ok(at >= 0, card);
            assert.match(rows[at + 1], /data-ct-sub-live[\s\S]*2 earlier steps by the sub-agent/);
            assert.match(rows[at + 2], /^<li class="ovt-w-tool is-ok" data-ct-sub-live>[\s\S]*Searched the web for B price/);
            assert.match(rows[at + 3], /^<li class="ovt-w-tool is-run" data-ct-sub-live>[\s\S]*Read shop\.example[\s\S]*ovt-dot/);
            assert.match(rows[at + 3], /<span class="ovt-sr">Working on it\. Read shop\.example<\/span>/);
            assert.match(card, /data-ovt-live>Using Sub-agent: Read shop\.example…/, 'the live line names the step in hand');
        });

        await check('a reader of the shared task never gets them', async () => {
            const first = await share(`/api/v1/run/${encodeURIComponent(id)}/share`, { as: kim });
            assert.strictEqual(first.status, 200, first.text);
            const saved = await share(`/api/v1/run/${encodeURIComponent(id)}/share`, { as: kim, method: 'PUT', json: { audience: 'link' }, headers: { 'if-match': first.headers.get('etag') } });
            assert.strictEqual(saved.status, 200, saved.text);
            const card = (await t.get(`/chat/turn/${id}`, { as: bo })).text;
            assert.ok(!card.includes('Read shop.example') && !card.includes('data-ct-sub-live'), card);
        });

        await check('once it ends the live rows go, and the stored result is what shows', async () => {
            t.ctx.loop.workingSubAgents = () => [];
            await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'delegate', call_id: 'd7', is_error: true, text: 'Sub-agent: stopped before it finished.',
                sub_steps: { list: [{ title: 'Searched the web for B price', ok: true }, { title: 'Read shop.example', ok: null }], more: 0 } });
            await store.updateTask(s, id, { state: 'cancelled' });
            const page = (await t.get(`/chat/${id}`, { as: kim })).text;
            assert.ok(!page.includes('data-ct-sub-live'));
            assert.match(page, /Sub-agent: stopped before it finished\./);
            assert.match(page, /Searched the web for B price[\s\S]*Read shop\.example/, 'the steps it took before the stop stay');
        });
    } finally {
        t.ctx.loop.workingSubAgents = realWorking;
        await t.close();
    }
    done();
})();
