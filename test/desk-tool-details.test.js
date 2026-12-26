'use strict';
/**
 * Desk tool details on demand (plan 255): with ACTOR_DESK_TOOLS_COMPACT=1 the computer_* tools reach the model as one
 * short line each, and tool_details loads one tool's full input, its permission rules (read from the gates that enforce
 * them) and what is kept. Off by default: nothing changes until the switch is on.
 */
const assert = require('assert');
const path = require('path');
const { createRegistry } = require('../server/runtime/tools');
const configLib = require('../server/config');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')}`); } };

const env = { NODE_ENV: 'test', ACTOR_SEARCH_URL: 'https://search.example', ACTOR_TOOLS_URL: 'https://tools.example', ACTOR_BOT_URL: 'https://bot.example', ACTOR_CODES_URL: 'https://codes.example', OV_OAUTH_CLIENT_SECRET: 's' };
const off = configLib.load(env);
const on = configLib.load({ ...env, ACTOR_DESK_TOOLS_COMPACT: '1' });
const reg = createRegistry({ dir: path.join(__dirname, '..', 'server', 'runtime', 'tools'), strict: true, log: { warn() {} } });
const models = { chat: async () => ({ text: 'a reading of the screen' }) };
const person = 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
const defs = (config, o = {}) => reg.definitions({ config, models, requester: person, ...o });
const desk = (list) => list.filter((d) => /^computer_/.test(d.function.name));
const details = async (tool, o = {}) => {
    const out = await reg.run('tool_details', { tool }, { config: on, models, requester: person, ...o });
    return { out, data: out.isError ? null : JSON.parse(out.text) };
};

(async () => {
    await ok('off by default: the computer tools keep their full schemas and tool_details does not exist', async () => {
        assert.strictEqual(off.loop.compactDeskTools, false);
        assert.strictEqual(on.loop.compactDeskTools, true);
        const list = defs(off);
        assert.ok(desk(list).length >= 8, 'the computer tools are offered');
        assert.strictEqual(list.find((d) => d.function.name === 'computer_browser').function.parameters, reg.get('computer_browser').input);
        assert.ok(!list.some((d) => d.function.name === 'tool_details'));
        const out = await reg.run('tool_details', { tool: 'computer_browser' }, { config: off, models, requester: person });
        assert.strictEqual(out.isError, true);
        assert.match(out.text, /unknown tool tool_details/);
    });

    await ok('on: each computer tool is one short line without a schema, the rest are unchanged, and tool_details is offered once', async () => {
        const full = defs(off);
        const compact = defs(on);
        for (const d of desk(compact)) {
            assert.deepStrictEqual(d.function.parameters, { type: 'object', properties: {}, additionalProperties: true }, d.function.name);
            assert.match(d.function.description, /Call tool_details first/, d.function.name);
            assert.ok(d.function.description.length < 220, d.function.name);
        }
        const others = (list) => list.filter((d) => !/^computer_/.test(d.function.name) && d.function.name !== 'tool_details');
        assert.deepStrictEqual(others(compact), others(full), 'tools that are not computer tools do not change');
        assert.strictEqual(compact.filter((d) => d.function.name === 'tool_details').length, 1);
        const size = (list) => JSON.stringify(desk(list)).length;
        assert.ok(size(compact) * 3 < size(full), `the computer tools are much shorter (${size(compact)} vs ${size(full)} characters)`);
        // No computer tools for this task (nobody signed in): no tool_details either.
        assert.ok(!defs(on, { requester: null }).some((d) => d.function.name === 'tool_details'));
    });

    await ok('tool_details gives the full input and the approval gate\'s own answer for each action', async () => {
        const { data: browser } = await details('computer_browser');
        assert.deepStrictEqual(browser.input, reg.get('computer_browser').input);
        assert.strictEqual(browser.description, reg.get('computer_browser').description);
        assert.strictEqual(browser.permission.changes_things, true);
        const by = Object.fromEntries(browser.permission.approval.map((a) => [a.action, a]));
        assert.strictEqual(by.read.asks, false, 'reading never waits');
        assert.strictEqual(by.close.asks, false);
        assert.deepStrictEqual([by.open.asks, by.open.always_allow], [true, true], 'one exact address may be allowed for good');
        assert.deepStrictEqual([by.click.asks, by.click.always_allow], [true, false], 'a click acts on whatever page is open');
        assert.match(by.open.what, /browser/);
        assert.match(browser.permission.always_ask, /money, a password, a deletion, a new recipient/);
        assert.match(browser.kept, /30 days/);
        assert.match(browser.kept, /sign-ins/);

        const { data: input } = await details('computer_input');
        assert.ok(input.permission.approval.every((a) => a.asks && a.always_allow === false), 'typing and clicking are never allowed for good');

        const { data: screen } = await details('computer_screen');
        assert.strictEqual(screen.permission.changes_things, false);
        assert.ok(screen.permission.approval.every((a) => a.asks === false));
        assert.match(screen.kept, /not stored/);
        assert.match(screen.kept, /one hour/);
    });

    await ok('tool_details shows this run\'s own settings and rules, and never describes a tool the task is not offered', async () => {
        const runPolicy = {
            settings: { files: 'write', network: 'on' },
            site: [{ match: { tool: 'computer_write' }, decision: 'deny', why: 'no writes on this site' }],
            person: [
                { match: { tool: 'computer_run' }, decision: 'ask', why: 'ask me before any program' },
                { match: { tool: 'computer_run', args: { argv: 'git*' } }, decision: 'allow' },
            ],
        };
        const { data: run } = await details('computer_run', { runPolicy });
        assert.deepStrictEqual(run.permission.rule, { decision: 'ask', why: 'ask me before any program', from: 'person' });
        assert.strictEqual(run.permission.rules_on_input, 1, 'a rule on the input is decided at the call');
        assert.strictEqual(run.permission.settings, null);
        assert.ok(!defs(on, { runPolicy }).some((d) => d.function.name === 'computer_write'), 'a denied tool is not offered');
        const denied = await details('computer_write', { runPolicy });
        assert.strictEqual(denied.out.isError, true);
        assert.match(denied.out.text, /not one of the computer tools offered/);
        const readOnly = await details('computer_run', { runPolicy: { settings: { files: 'read', network: 'on' }, site: [], person: [] } });
        assert.strictEqual(readOnly.out.isError, true, 'a run that may only read is not offered computer_run');
        for (const name of ['search_web', 'list_my_computers', 'nothing']) assert.strictEqual((await details(name)).out.isError, true, name);
        assert.strictEqual((await details('computer_run', { requester: null })).out.isError, true, 'no signed-in person, no computer tools');
    });

    // The loop's own narrowing (a product turn's allow-list, a day lane, a checkpoint, a sub-agent, code mode): a short
    // computer entry never reaches the model without tool_details beside it, and tool_details describes only what is offered.
    const { createLoop } = require('../server/runtime/loop');
    const checkpointState = require('../server/runtime/checkpoint-state');
    const call = (name, args, id = `c${Math.random().toString(16).slice(2)}`) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    const reply = ({ text = '', tools = [] } = {}) => ({ message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) }, text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake' });
    const loopWith = (script) => {
        const chats = [];
        let n = 0;
        const fake = {
            chats,
            resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true }; },
            async chat(req) {
                chats.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
                if (req.tier === 'fast') return reply({ text: JSON.stringify({ kind: 'answer', risk: 'low', facts: { given: [], lookup: ['a', 'b'], derive: [] }, assumptions: [], steps: [{ goal: 'Do it' }, { goal: 'Answer' }] }) });
                return reply(script(req, n++));
            },
        };
        const cfg = configLib.load({ ...env, ACTOR_DESK_TOOLS_COMPACT: '1', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
        const events = [];
        const loop = createLoop({ config: cfg, models: fake, registry: reg, log: { warn() {}, log() {} } });
        const args = (extra = {}) => ({ task: 'Look at my computer and answer', requester: person, taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ', mode: 'balanced', emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1, ...extra });
        return { loop, chats, events, args };
    };
    const offeredIn = (chats) => chats.filter((c) => c.tier !== 'fast' && Array.isArray(c.tools));
    const fnOf = (chat, name) => (chat.tools.find((t) => t.function.name === name) || {}).function || null;
    // A tool's answer as the model got it (the loop wraps it as evidence: { evidence, tool, result }).
    const toolAnswer = (chats, id) => {
        const got = JSON.parse(chats.flatMap((c) => c.messages).find((m) => m.tool_call_id === id).content);
        return typeof got.result === 'string' ? JSON.parse(got.result) : got;
    };

    await ok('a product turn that names a computer tool but not tool_details gets that tool\'s full schema, never a short line it cannot load', async () => {
        const m = loopWith(() => ({ text: 'Done.' }));
        await m.loop.run(m.args({ allowedTools: ['computer_browser', 'search_web'] }));
        const first = offeredIn(m.chats)[0];
        assert.deepStrictEqual(fnOf(first, 'computer_browser').parameters, reg.get('computer_browser').input);
        assert.ok(!fnOf(first, 'tool_details'), 'the caller\'s allow-list is not widened');
        const named = loopWith(() => ({ text: 'Done.' }));
        await named.loop.run(named.args({ allowedTools: ['computer_browser', 'tool_details'] }));
        const short = fnOf(offeredIn(named.chats)[0], 'computer_browser');
        assert.match(short.description, /Call tool_details first/);
        assert.ok(fnOf(offeredIn(named.chats)[0], 'tool_details'), 'a turn that names tool_details keeps the short line');
    });

    await ok('a day lane with no computer tool is not offered tool_details, and a lane\'s tool_details refuses a tool the lane leaves out', async () => {
        const day = (lane) => ({ run: async () => ({ lane }), lanes: require('../server/day/lanes').LANES, retainDesk: async () => false, guardTool: async () => ({ approved: false, text: 'held', isError: true }) });
        const brief = loopWith(() => ({ text: 'Your brief.' }));
        await brief.loop.run(brief.args({ day: day('brief_me') }));
        assert.ok(offeredIn(brief.chats).every((c) => !fnOf(c, 'tool_details') && !c.tools.some((t) => /^computer_/.test(t.function.name))));
        const work = loopWith((req, n) => (n === 0 ? { tools: [call('tool_details', { tool: 'computer_page_check' }, 'pc'), call('tool_details', { tool: 'computer_browser' }, 'br')] } : { text: 'Done.' }));
        await work.loop.run(work.args({ day: day('find_work') }));
        assert.ok(!fnOf(offeredIn(work.chats)[0], 'computer_page_check'), 'the lane does not offer it');
        assert.match(toolAnswer(work.chats, 'pc').error, /not one of the computer tools offered/);
        assert.deepStrictEqual(toolAnswer(work.chats, 'br').input, reg.get('computer_browser').input);
    });

    await ok('a checkpoint saved before the switch was on resumes with full computer schemas', async () => {
        const m = loopWith(() => ({ text: 'Done.' }));
        const saved = checkpointState.snapshot({
            task: 'Look at my computer and answer', tier: 'smart', tools: [], allow: new Set(['computer_browser', 'search_web']),
            messages: [{ role: 'system', content: 'Complete the task.' }, { role: 'user', content: 'Look at my computer and answer' }],
        });
        await m.loop.run(m.args({ resume: { state: saved } }));
        const first = offeredIn(m.chats)[0];
        assert.deepStrictEqual(fnOf(first, 'computer_browser').parameters, reg.get('computer_browser').input);
        assert.ok(!fnOf(first, 'tool_details'), 'the checkpoint\'s allow-list is not widened');
    });

    await ok('a sub-agent handed only a computer tool gets its full schema', async () => {
        const m = loopWith((req, n) => (n === 0 ? { tools: [call('delegate', { goal: 'Read the notes file', tools: ['computer_read'] }, 'd1')] } : { text: 'Done.' }));
        await m.loop.run(m.args({ mode: 'best' }));
        const child = offeredIn(m.chats).find((c) => c.tools.length && c.tools.every((t) => t.function.name !== 'delegate') && fnOf(c, 'computer_read'));
        assert.ok(child, 'the sub-agent was asked');
        assert.deepStrictEqual(fnOf(child, 'computer_read').parameters, reg.get('computer_read').input);
    });

    await ok('code mode keeps tool_details a direct tool beside the computer tools that act', async () => {
        const m = loopWith(() => ({ text: 'Done.' }));
        await m.loop.run(m.args({ codeMode: true }));
        const first = offeredIn(m.chats)[0];
        assert.match(fnOf(first, 'computer_browser').description, /Call tool_details first/);
        assert.ok(fnOf(first, 'tool_details'), 'the tool the short line names can be called');
    });

    // Main's assignment tree (plan 246) narrows a sub-agent's tools to what its node issued: that subset is settled too.
    const NODE = 'asg_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const childOf = (chats) => offeredIn(chats).find((c) => /You are a sub-agent/.test(String((c.messages[0] || {}).content || '')));
    await ok('a sub-agent whose node issues a computer tool without tool_details gets its full schema, and tool_details never goes alone', async () => {
        const m = loopWith((req, n) => (n === 0 ? { tools: [call('delegate', { goal: 'Read the notes file', tools: ['computer_read', 'computer_list', 'tool_details'] }, 'd1')] } : { text: 'Done.' }));
        const asked = [];
        const args = m.args({ mode: 'best' });
        args.assign = async (spec) => { asked.push(spec.grant.tools); return { id: NODE, grant_tools: ['computer_read'], grant_files: null, grant_budget_usd: 0.1, effective_level: 'ask' }; };
        args.closeAssignment = async () => {};
        await m.loop.run(args);
        assert.ok(asked[0].includes('tool_details') && asked[0].includes('computer_read'), 'the child asked for the short lines with tool_details');
        const child = childOf(m.chats);
        assert.ok(child, 'the sub-agent was asked');
        assert.deepStrictEqual(child.tools.map((t) => t.function.name), ['computer_read'], 'only what the node issued');
        assert.deepStrictEqual(fnOf(child, 'computer_read').parameters, reg.get('computer_read').input, 'with its full schema, not a short line it cannot load');

        const alone = loopWith((req, n) => (n === 0 ? { tools: [call('delegate', { goal: 'Look it up', tools: ['computer_read', 'tool_details', 'calculate'] }, 'd2')] } : { text: 'Done.' }));
        const a2 = alone.args({ mode: 'best' });
        a2.assign = async () => ({ id: NODE, grant_tools: ['tool_details', 'calculate'], grant_files: null, grant_budget_usd: 0.1, effective_level: 'ask' });
        a2.closeAssignment = async () => {};
        await alone.loop.run(a2);
        const c2 = childOf(alone.chats);
        assert.ok(c2, 'the second sub-agent was asked');
        assert.ok(!fnOf(c2, 'tool_details'), 'no computer tool issued, so no tool_details');
    });

    await ok('a code-mode checkpoint whose one saved read is a computer tool resumes it with its full schema', async () => {
        const m = loopWith(() => ({ text: 'Done.' }));
        const saved = checkpointState.snapshot({
            task: 'Look at my computer and answer', tier: 'smart', tools: [], allow: new Set(['computer_browser']),
            codeTools: [{ type: 'function', function: { name: 'computer_list' } }],
            messages: [{ role: 'system', content: 'Complete the task.' }, { role: 'user', content: 'Look at my computer and answer' }],
        });
        await m.loop.run(m.args({ resume: { state: saved } }));
        const first = offeredIn(m.chats)[0];
        assert.ok(fnOf(first, 'computer_list'), 'the saved read is back as a plain tool (fewer than two reads)');
        assert.deepStrictEqual(fnOf(first, 'computer_list').parameters, reg.get('computer_list').input);
        assert.deepStrictEqual(fnOf(first, 'computer_browser').parameters, reg.get('computer_browser').input);
        assert.ok(!fnOf(first, 'tool_details'), 'the checkpoint\'s allow-list is not widened');
        assert.strictEqual(first.tools.filter((t) => t.function.name === 'computer_list').length, 1, 'offered once');
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
