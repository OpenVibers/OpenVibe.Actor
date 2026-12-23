'use strict';
/**
 * A restart never widens what a run may call, in code mode too (plan 59: one agent runtime; the restart's
 * authorization). A product turn names the tools its run may use (`tools`), and the agent engine may run them in code
 * mode, behind tools_search and tools_code. When the process stops and the run resumes from its checkpoint, or the
 * person forks a step with one tool taken off, the script may call only what the run had before: never another read
 * the registry offers now (the person's memory, a paid web search), and never the tool the fork took off.
 *
 * The loop runs against a scripted model, a fake registry of read-only tools and an in-memory checkpoint store that
 * strips secrets the way the sealed one does.
 */
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const { stripSecrets } = require('../server/runtime/checkpoints');
const configLib = require('../server/config');

const failures = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

const T = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const F = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPR';
const REQUESTER = 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
const ALLOWED = ['lookup', 'calculate', 'convert'];
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});
const script = (code, id) => ({ tools: [call('tools_code', { code }, id)] });

function models(steps) {
    let n = 0;
    return {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true }; },
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the address'], derive: [] }, assumptions: [], steps: [{ goal: 'Look it up' }, { goal: 'Answer' }] }) });
            const next = steps[Math.min(n++, steps.length - 1)];
            if (next instanceof Error) throw next;
            return reply(next);
        },
    };
}

// Every tool the registry offers is a read; the caller allowed only two of them.
const ran = [];
const tools = {
    lookup: { name: 'lookup', scope: 'public' },
    calculate: { name: 'calculate', scope: 'public' },
    convert: { name: 'convert', scope: 'public' },
    memory_read: { name: 'memory_read', scope: 'person' },
    search_web: { name: 'search_web', scope: 'person' },
};
const registry = {
    get: (name) => tools[name] || null,
    definitions: () => Object.keys(tools).map((name) => ({ type: 'function', function: { name, description: `The ${name.replace(/_/g, ' ')} tool.`, parameters: { type: 'object', properties: {} } } })),
    run: async (name) => { ran.push(name); return { text: `${name} answered`, sources: [] }; },
};

function checkpointStore() {
    const rows = new Map();
    return {
        enabled: true,
        async save({ taskId, step, state }) { rows.set(`${taskId}|${step}`, { step, state: JSON.parse(JSON.stringify(stripSecrets(state))) }); return step; },
        last(taskId) { return [...rows.entries()].filter(([k]) => k.startsWith(`${taskId}|`)).map(([, v]) => v).sort((a, b) => b.step - a.step)[0] || null; },
    };
}

const loopWith = (steps, checkpoints) => createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' }), models: models(steps), registry, checkpoints, log: { warn() {}, log() {} } });
const args = (extra) => ({
    task: 'Look up the address', requester: REQUESTER, taskId: T, mode: 'balanced', codeMode: true,
    emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, ...extra,
});
// What a script saw: the tool names it may call, from inside the sandbox.
const NAMES = 'return Object.keys(tools).sort();';
const namesFrom = (state) => {
    const last = state.messages.filter((m) => m.role === 'tool').pop();
    const body = JSON.parse(last.content);
    return JSON.parse(body.result).result;
};

(async () => {
    // The checkpoint the first process leaves: one script step under the caller's two tools, then the stop.
    let saved = null;

    await ok('before the restart: code mode offers the script only the three tools the caller allowed', async () => {
        ran.length = 0;
        const cps = checkpointStore();
        const loop = loopWith([script(`${NAMES}`, 'c1'), new Error('the process stopped')], cps);
        await assert.rejects(loop.run(args({ allowedTools: ALLOWED, attempt: 0 })), /the process stopped/);
        saved = cps.last(T);
        assert.ok(saved, 'a checkpoint was written');
        assert.deepStrictEqual(namesFrom(saved.state), ['calculate', 'convert', 'lookup']);
    });

    await ok('after the restart: the resumed script still has only those three; another read the registry offers does not run', async () => {
        assert.ok(saved, 'the first check left a checkpoint');
        ran.length = 0;
        const cps = checkpointStore();
        const loop = loopWith([
            script(`${NAMES}`, 'c2'),
            script('return await tools.memory_read({});', 'c3'),
            { text: 'The address is in the lookup [E1].' },
        ], cps);
        await loop.run(args({ attempt: 1, resume: { step: saved.step, state: saved.state } }));
        const after = cps.last(T);
        const tool = after.state.messages.filter((m) => m.role === 'tool');
        const seen = JSON.parse(JSON.parse(tool[tool.length - 2].content).result).result;
        assert.deepStrictEqual(seen, ['calculate', 'convert', 'lookup'], 'the resumed script is offered no tool the caller did not allow');
        assert.ok(!ran.includes('memory_read'), `a tool outside the allow-list ran after the restart (${ran.join(', ')})`);
    });

    await ok('a checkpoint from the previous release (no list of reads): the caller\'s tools still bound the resume', async () => {
        assert.ok(saved, 'the first check left a checkpoint');
        ran.length = 0;
        const legacy = JSON.parse(JSON.stringify(saved.state));
        delete legacy.codeReads;
        const cps = checkpointStore();
        const loop = loopWith([script(`${NAMES}`, 'l1'), script('return await tools.search_web({});', 'l2'), { text: 'Done.' }], cps);
        await loop.run(args({ attempt: 1, allowedTools: ALLOWED, resume: { step: saved.step, state: legacy } }));
        const tool = cps.last(T).state.messages.filter((m) => m.role === 'tool');
        const seen = JSON.parse(JSON.parse(tool[tool.length - 2].content).result).result;
        assert.deepStrictEqual(seen, ['calculate', 'convert', 'lookup']);
        assert.ok(!ran.includes('search_web'), 'a paid read outside the allow-list ran after the restart');
    });

    await ok('a fork that takes one tool off: the forked script cannot call it', async () => {
        assert.ok(saved, 'the first check left a checkpoint');
        ran.length = 0;
        const cps = checkpointStore();
        const loop = loopWith([
            script(`${NAMES}`, 'f1'),
            script('return await tools.lookup({});', 'f2'),
            { text: 'Done without the lookup.' },
        ], cps);
        await loop.run(args({ taskId: F, attempt: 0, fork: { step: saved.step, checkpoint: { state: saved.state }, change: { kind: 'tool', tool: 'lookup' } } }));
        const after = cps.last(F);
        const tool = after.state.messages.filter((m) => m.role === 'tool');
        const seen = JSON.parse(JSON.parse(tool[tool.length - 2].content).result).result;
        assert.deepStrictEqual(seen, ['calculate', 'convert'], 'the fork offers the caller\'s tools without the one it took off');
        assert.ok(!ran.includes('lookup'), 'the tool the fork took off ran');
    });

    console.log(failures.length ? `\n${failures.length} failed` : '\nall passed');
    process.exit(failures.length ? 1 : 0);
})();
