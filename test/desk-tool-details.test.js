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

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
