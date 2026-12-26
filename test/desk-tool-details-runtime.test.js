'use strict';
/**
 * Desk tool details on demand (plan 255) in the older runtime (agents/tools.js, the openvibe-runtime adapter): with
 * ACTOR_DESK_TOOLS_COMPACT=1 its computer_* tools are the same short lines as the agent loop's, and its tool_details
 * gives the same input, permission rules and what is kept as the loop's registry. Off by default: nothing changes.
 */
const assert = require('assert');
const path = require('path');
const { startProviders } = require('./helpers/providers');
const { createAdapters } = require('../server/agents/adapters');
const { RATES } = require('../server/agents/catalog');
const { createOpenVibeTools } = require('../server/agents/tools');
const { createComputers } = require('../server/agents/computers');
const { createRegistry } = require('../server/runtime/tools');
const configLib = require('../server/config');
const kinds = require('../server/agents/kinds');
const { check, done } = require('./helpers/boot');

const person = 'user:usr_01M4W5JBFEG3QG9ER8W1A2K0RX';
const env = { NODE_ENV: 'test', OV_NETWORK_URL: 'http://network.test', OV_OAUTH_CLIENT_ID: 'actor', OV_OAUTH_CLIENT_SECRET: 's', ACTOR_SEARCH_URL: 'http://search.test', ACTOR_TOOLS_URL: 'http://tools.test', ACTOR_BOT_URL: 'http://bot.test', ACTOR_CODES_URL: 'http://codes.test' };

// A Bot that is never reached: the checks here stop before a machine is asked (a list, a description, a pending approval).
const botCalls = [];
const fetchImpl = async (url) => {
    const u = new URL(url);
    if (/\/machines/.test(u.pathname)) { botCalls.push(u.pathname); return new Response('{}', { status: 500 }); }
    return new Response(JSON.stringify({ tools: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc-token' }) };
const vision = async () => ({ text: 'a window', cost_usd: 0 });
const legacy = (config, o = {}) => createOpenVibeTools({ config, fetchImpl, computers: createComputers({ config, fetchImpl, tokens }), ...o });
const names = (list) => list.map((d) => d.function.name);
const desk = (list) => list.filter((d) => /^computer_/.test(d.function.name));
const parse = (s) => JSON.parse(s);

(async () => {
    const p = await startProviders();
    const off = configLib.load({ ...env, ...p.env });
    const on = configLib.load({ ...env, ...p.env, ACTOR_DESK_TOOLS_COMPACT: '1' });
    const reg = createRegistry({ dir: path.join(__dirname, '..', 'server', 'runtime', 'tools'), strict: true, log: { warn() {} } });
    const models = { chat: async () => ({ text: 'a reading of the screen' }) };
    const loopDetails = async (tool) => parse((await reg.run('tool_details', { tool }, { config: on, models, requester: person })).text);

    await check('off by default: the older runtime keeps the full computer schemas and has no tool_details', async () => {
        assert.strictEqual(off.loop.compactDeskTools, false);
        const t = legacy(off, { vision });
        const list = await t.definitions({ requester: person });
        assert.ok(desk(list).length >= 7, 'the computer tools are offered');
        assert.ok(desk(list).every((d) => Object.keys(d.function.parameters.properties).includes('machine')));
        assert.ok(!names(list).includes('tool_details'));
        assert.match(await t.call('tool_details', { tool: 'computer_browser' }, { requester: person }), /unknown tool tool_details/);
    });

    await check('on: the same short lines as the agent loop, the rest unchanged, tool_details once', async () => {
        const full = await legacy(off, { vision }).definitions({ requester: person });
        const compact = await legacy(on, { vision }).definitions({ requester: person });
        const loop = reg.definitions({ config: on, models, requester: person });
        for (const d of desk(compact)) {
            assert.deepStrictEqual(d.function.parameters, { type: 'object', properties: {}, additionalProperties: true }, d.function.name);
            assert.deepStrictEqual(d, loop.find((l) => l.function.name === d.function.name), `${d.function.name} reads as in the loop`);
        }
        const others = (list) => list.filter((d) => !/^computer_/.test(d.function.name) && d.function.name !== 'tool_details');
        assert.deepStrictEqual(others(compact), others(full), 'list_my_computers, hand_to_person and the rest do not change');
        assert.deepStrictEqual(compact.filter((d) => d.function.name === 'tool_details'), loop.filter((d) => d.function.name === 'tool_details'));
        assert.strictEqual(names(compact).filter((n) => n === 'tool_details').length, 1);
        // Nobody signed in (a chat ask): no computer tools, so no tool_details, and a call to it is refused.
        const anon = await legacy(on, { vision }).definitions({ requester: null });
        assert.ok(!names(anon).some((n) => /^computer_|^tool_details$/.test(n)));
        assert.match(parse(await legacy(on, { vision }).call('tool_details', { tool: 'computer_read' }, { requester: null })).error, /not one of the computer tools offered/);
    });

    await check('tool_details gives the full input and the same permission and keep details as the loop', async () => {
        const t = legacy(on, { vision });
        const full = await legacy(off, { vision }).definitions({ requester: person });
        for (const tool of names(desk(full))) {
            const mine = parse(await t.call('tool_details', { tool }, { requester: person }));
            assert.deepStrictEqual(mine.input, full.find((d) => d.function.name === tool).function.parameters, tool);
            const theirs = await loopDetails(tool);
            assert.strictEqual(mine.permission.always_ask, theirs.permission.always_ask, tool);
            assert.strictEqual(mine.kept, theirs.kept, `${tool}: what is kept matches`);
            if (reg.get(tool).acts) {
                assert.deepStrictEqual(mine.permission.approval, theirs.permission.approval, `${tool}: the gate's answers match the loop's`);
            } else {
                // This runtime asks the gate before every call, reads too (stepFor names them "an action by a connected
                // tool"): its details say so, where the loop's say the gate is not asked.
                assert.ok(theirs.permission.approval.every((a) => !a.asks), tool);
                assert.ok(mine.permission.approval.every((a) => a.asks && a.what === kinds.label('actor.action')), `${tool}: says what this runtime's gate does`);
            }
        }
        // And that is what the gate is really asked here.
        const asked = [];
        await t.call('computer_list', { machine: 'dev_x', path: '/home' }, { requester: person, requestApproval: async (step) => { asked.push(step.kind); return { pending: true, id: 'apr_0', url: 'https://openvibe.actor/me/approvals' }; } });
        assert.deepStrictEqual(asked, ['actor.action']);
        const browser = parse(await t.call('tool_details', { tool: 'computer_browser' }, { requester: person }));
        const by = Object.fromEntries(browser.permission.approval.map((a) => [a.action, a]));
        assert.deepStrictEqual([by.read.asks, by.open.asks, by.open.always_allow, by.click.always_allow], [false, true, true, false]);
        const deskBy = Object.fromEntries(parse(await t.call('tool_details', { tool: 'computer_desk' }, { requester: person })).permission.approval.map((a) => [a.action, a.asks]));
        assert.deepStrictEqual(deskBy, { start: true, stop: true, status: false }, 'a desk\'s status never waits');
        assert.deepStrictEqual(botCalls, [], 'describing a tool asks no machine');
    });

    await check('it describes only the computer tools this task is offered', async () => {
        const blind = legacy(on);   // no vision model: no computer_screen or computer_input
        assert.ok(!names(await blind.definitions({ requester: person })).includes('computer_screen'));
        for (const tool of ['computer_screen', 'computer_input', 'computer_page_check', 'hand_to_person', 'search_web', '']) {
            assert.match(parse(await blind.call('tool_details', { tool }, { requester: person })).error, /not one of the computer tools offered/, tool || 'empty');
        }
    });

    await check('a short entry still goes through the approval gate with the real input', async () => {
        const asked = [];
        const requestApproval = async (step) => { asked.push(step); return { pending: true, id: 'apr_1', url: 'https://openvibe.actor/me/approvals' }; };
        const out = parse(await legacy(on).call('computer_run', { machine: 'dev_x', argv: ['rm', '-rf', '/tmp/a'] }, { requester: person, requestApproval }));
        assert.match(out.error, /must approve it first/);
        assert.deepStrictEqual([asked[0].kind, asked[0].category], ['computer.run', 'delete']);
        asked.length = 0;
        await legacy(on).call('tool_details', { tool: 'computer_run' }, { requester: person, requestApproval });
        assert.deepStrictEqual(asked, [], 'loading a description is not a step to approve');
    });

    await check('the openvibe-runtime adapter sends the model the short lines and tool_details', async () => {
        p.state.runtime = 'answer';
        const adapters = createAdapters({ config: on, rates: RATES, tools: legacy(on, { vision }) });
        await adapters.run['openvibe-runtime']({ task: 'what is open on my computer', requester: person, signal: new AbortController().signal, emit: async () => {}, meter: async () => {}, budgetLeft: () => 1 });
        const sent = p.requests.find((r) => r.body && Array.isArray(r.body.tools)).body.tools;
        assert.ok(names(sent).includes('tool_details'));
        assert.deepStrictEqual(sent.find((d) => d.function.name === 'computer_browser').function.parameters.properties, {});
    });

    await p.close();
    done();
})();
