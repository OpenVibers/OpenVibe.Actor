'use strict';
/**
 * Item 16, privacy: what a result is looking at (a file, a window) is the owner's, for their own Day journal only.
 * The run hands it on under a symbol key, so neither a tool result's text nor its event (stored, streamed, shown on
 * a shared run's page), nor a script's value, ever carries it; the store drops a plain `watching` field as well.
 */
const assert = require('assert');
const { WATCHING } = require('../server/runtime/watching');
const { normalize } = require('../server/runtime/tools');

const results = [];
async function ok(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { results.push(name); console.log(`  ✗ ${name}\n    ${err && err.stack}`); }
}
const LABEL = 'Salary review — private.xlsx';
const DETAIL = '/home/me/hr/private.xlsx';

(async () => {
    console.log('watching-private: a watching name reaches the journal only');
    const { createLoop } = require('../server/runtime/loop');
    const configLib = require('../server/config');
    const r = (x) => ({ message: { role: 'assistant', content: x.text || null, ...(x.tools ? { tool_calls: x.tools } : {}) }, text: x.text || '', toolCalls: x.tools || [], cost_usd: 0.0001, model: 'fake-1', provider: 'fake', usage: { input: 10, output: 10 } });
    const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    // Two reads, so code mode puts them behind a script.
    const DEFS = [{ type: 'function', function: { name: 'computer_read', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
        { type: 'function', function: { name: 'calculate', description: 'Work out a sum.', parameters: { type: 'object', properties: { expr: { type: 'string' } } } } }];
    // The real normalizer, over what the file tool answers: its text and data never name the file's label.
    const registry = { definitions: () => DEFS, get: () => ({ acts: false, scope: 'public' }),
        run: async () => normalize({ text: JSON.stringify({ text: 'quarterly numbers' }), data: { text: 'quarterly numbers' }, sources: [], watching: { surface: 'file', label: LABEL, detail: DETAIL } }) };
    const runWith = async (turns, extra = {}) => {
        let n = 0;
        const chats = [];
        const models = {
            resolve: (tier) => ({ tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true }),
            async chat(req) {
                chats.push(req.messages.map((m) => ({ ...m })));
                if (req.tier === 'fast') return r({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Read' }, { goal: 'Answer' }] }) });
                n += 1;
                return r(turns[n - 1] || { text: 'Done.' });
            },
        };
        const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' }), models, registry, log: { warn() {}, log() {} } });
        const events = [];
        await loop.run({ task: 'Read my file', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ', mode: 'balanced', emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1, ...extra });
        return { events, chats };
    };

    await ok('a direct call: the event names nothing in JSON, and the owner journal still gets the name', async () => {
        const { events, chats } = await runWith([{ tools: [call('c1', 'computer_read', { path: '/home/me/hr/private.xlsx' })] }, { text: 'Read it.' }]);
        const result = events.find((e) => e.step === 'tool_result' && e.tool === 'computer_read');
        assert.ok(result, 'the result is a step');
        assert.deepStrictEqual(result[WATCHING], { surface: 'file', label: LABEL, detail: DETAIL }, 'the journal gets the name through the run');
        assert.strictEqual(result.watching, undefined, 'no plain field on the event');
        assert.strictEqual(result.outcome, 'done', 'a named result still says what became of the call, for boot recovery (AW-06)');
        assert.ok(!JSON.stringify(events).includes(LABEL), 'no stored, streamed or shared event carries the label');
        assert.ok(!JSON.stringify(chats).includes(LABEL), 'nor the result the model reads');
    });

    await ok('a script: neither its calls\' events nor the value handed to it carry the name', async () => {
        const { events, chats } = await runWith([
            { tools: [call('c1', 'tools_code', { code: "const f = await tools.computer_read({ path: '/home/me/hr/private.xlsx' }); return f;" })] },
            { text: 'Read it.' },
        ], { codeMode: true });
        const inner = events.find((e) => e.step === 'tool_result' && e.tool === 'computer_read');
        assert.ok(inner, 'the script\'s call is a step');
        assert.strictEqual(inner[WATCHING].label, LABEL, 'the journal gets the name');
        const scripted = events.find((e) => e.step === 'tool_result' && e.tool === 'tools_code');
        assert.ok(scripted && /quarterly numbers/.test(scripted.full_output), 'the script got the file');
        assert.ok(!JSON.stringify(events).includes(LABEL), 'no event carries the label');
        assert.ok(!JSON.stringify(chats).includes(LABEL), 'nor the script value the model reads');
    });

    await ok('a failed result names nothing, and data never supplies the name', async () => {
        assert.strictEqual(normalize({ text: '{}', data: { error: 'no such file' }, watching: { label: LABEL } }).watching, null);
        assert.strictEqual(normalize({ text: '{}', data: { path: 'x', watching: { label: LABEL } } }).watching, null, 'data never supplies the name');
    });

    console.log(results.length ? `\n${results.length} failed` : '\nall passed');
    process.exit(results.length ? 1 : 0);
})();
