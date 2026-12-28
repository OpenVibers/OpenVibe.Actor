'use strict';
/**
 * computer_input answers with a desk.v1 receipt (link.desk-receipt@1, openvibe-contracts): Link's input ack is
 * dispatch only, so it is unverifiable, never "confirmed". A refusal that never reached the machine is refused with
 * its own code (user_control, session_ended, no_route, session_owned_by_other, control_denied). A late, lost or failed
 * answer has no receipt and says it may have happened. The same answer reaches the agents' tool, the runtime's tool and
 * a desk on a desk host (Run).
 *   node test/desk-receipt.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { createOpenVibeTools } = require('../server/agents/tools');
const { createComputers } = require('../server/agents/computers');
const { createRobots } = require('../server/agents/robots');
const computerInput = require('../server/runtime/tools/computer_input');
const driving = require('../server/agents/driving');
const { check, done } = require('./helpers/boot');

const ME = 'usr_01M4W5JBFEG3QG9ER8W1A2K0RX';
const PC = 'dev_01M4W5JBFDG2TJ8C4FRDMCWBZ9';
const SESSION = 'ses_01M4W5JBFDG2TJ8C4FRDMCWBZ9';
const config = {
    networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 'actor-secret' },
    services: { searchUrl: '', toolsUrl: 'http://tools.test', botUrl: 'http://bot.test', runUrl: 'http://run.test' },
};
const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc-token' }) };
const CLICK = { action: 'click', x: 10, y: 20, width: 1280, height: 800 };

/**
 * Bot and Run stand-ins: each input command gets the next planned answer ([status, body] or a thrown error). Run's
 * GET /sessions/:id answers `session` ([status, body]); without it, Run has no such session (404).
 */
function upstream(plan, { session = null } = {}) {
    const sent = [];
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname === '/oauth/token') return reply(200, { access_token: 'fixture-jwt', token_type: 'Bearer', expires_in: 3600 });
        if (u.host === 'tools.test') return reply(200, { tools: [] });
        const body = init.body ? JSON.parse(init.body) : null;
        if (u.pathname.endsWith('/control/request')) return reply(200, { lease: { holder: { kind: 'person', subject: ME } } });
        if (u.pathname === `/api/v1/sessions/${SESSION}` && (init.method || 'GET') === 'GET') { sent.push({ path: u.pathname, look: true }); return session ? reply(session[0], session[1]) : reply(404, { code: 'run.session.not_found' }); }
        if (body && body.kind === 'input') {
            sent.push({ path: u.pathname, value: body.value });
            const next = plan.shift();
            if (next instanceof Error) throw next;
            return reply(next[0], next[1]);
        }
        return reply(404, { code: 'not_found' });
    };
    return { sent, fetchImpl };
}
const pcsOf = (up) => createComputers({ config, fetchImpl: up.fetchImpl, tokens });
const valid = (receipt) => { const v = contracts.validate('link.desk-receipt@1', receipt); assert.ok(v.valid, JSON.stringify(v.errors)); return receipt; };

(async () => {
    await check('an ack is a desk.v1 receipt: sent, unverifiable, never confirmed', async () => {
        const up = upstream([[200, { result: 'ack', data: { done: true, action: 'click', x: 20, y: 40 }, delivery: 'delivered' }]]);
        const out = await pcsOf(up).input(ME, PC, CLICK);
        assert.deepStrictEqual({ ...out, receipt: undefined }, { done: true, action: 'click', x: 20, y: 40, receipt: undefined });
        valid(out.receipt);
        assert.strictEqual(out.receipt.outcome, 'unverifiable');
        assert.strictEqual(out.receipt.verified, false);
        assert.ok(Number.isInteger(out.receipt.duration_ms) && out.receipt.duration_ms >= 0);
        assert.strictEqual(up.sent.length, 1);
    });

    await check('a refusal that never reached the machine keeps its own desk.v1 code', async () => {
        const cases = [
            [[409, { code: 'bot.person_driving', detail: 'the person is using it', delivery: 'not_delivered' }], 'user_control'],
            [[409, { code: 'bot.desk_leased', detail: 'that desk is held by an OpenVibe.Run session' }], 'session_owned_by_other'],
            [[409, { code: 'bot.device_offline', detail: 'offline', delivery: 'not_delivered' }], 'no_route'],
            [[404, { code: 'bot.device_not_found', detail: 'no such machine of yours' }], 'no_route'],
            [[403, { code: 'bot.agent_not_allowed', detail: 'off' }], 'control_denied'],
            [[409, { code: 'bot.computer_off', detail: 'off', delivery: 'not_delivered' }], 'control_denied'],
        ];
        for (const [answer, code] of cases) {
            const out = await pcsOf(upstream([answer])).input(ME, PC, CLICK);
            assert.ok(out.error, answer[1].code);
            assert.ok(!out.uncertain, answer[1].code);
            valid(out.receipt);
            assert.deepStrictEqual([out.receipt.outcome, out.receipt.refusal.code], ['refused', code], answer[1].code);
            assert.ok(out.receipt.refusal.hint.length > 10);
        }
    });

    await check('no answer, a late answer or a failed upstream is never a refusal: no receipt, and it may have happened', async () => {
        const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        const answers = [
            [200, { result: 'expired', reason: 'no acknowledgement before the deadline', delivery: 'uncertain' }],
            [200, { result: 'expired', reason: 'no acknowledgement before the deadline' }],   // a Bot from before delivery
            [409, { code: 'bot.command_pending', detail: 'the same command id is still in flight', delivery: 'uncertain' }],
            [409, { code: 'bot.person_driving', detail: 'held', delivery: 'uncertain' }],   // Bot's own word wins over the code
            [502, { code: 'bot.upstream', detail: 'bad gateway' }],
            timeout,
        ];
        for (const a of answers) {
            const out = await pcsOf(upstream([a])).input(ME, PC, CLICK);
            const name = a instanceof Error ? 'timeout' : JSON.stringify(a);
            assert.strictEqual(out.receipt, undefined, name);
            assert.strictEqual(out.uncertain, true, name);
            assert.match(out.error, /may still (have happened|run it)/, name);
            assert.match(out.error, /look before you send it again$/, name);
            assert.ok(!('delivery' in out), name);
        }
    });

    await check('the machine\'s own no is passed on as it is: no receipt, since part of an input may have run', async () => {
        const out = await pcsOf(upstream([[200, { result: 'nack', reason: 'xdotool failed', delivery: 'delivered' }]])).input(ME, PC, CLICK);
        assert.deepStrictEqual(out, { error: 'xdotool failed' });
    });

    await check('a stopped task still ends: an abort after Stop is not turned into an answer', async () => {
        const ctl = new AbortController();
        ctl.abort();
        const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        await assert.rejects(pcsOf(upstream([abort])).input(ME, PC, CLICK, { signal: ctl.signal }), /aborted/);
    });

    await check('the runtime tool\'s own time limit is a lost answer, not a stop: it may have happened (the task\'s Stop still ends it)', async () => {
        // The registry folds the tool's limit (computer_input: 40 s) into the signal it hands the tool. Its timer is the
        // registry's own AbortSignal.timeout: here it fires the moment the input reaches Bot, which still holds it.
        const { createRegistry } = require('../server/runtime/tools');
        const realTimeout = AbortSignal.timeout;
        let limit = null;
        AbortSignal.timeout = (ms) => {
            if (ms !== computerInput.timeoutMs) return realTimeout.call(AbortSignal, ms);
            limit = new AbortController();
            return limit.signal;
        };
        const task = new AbortController();
        const sent = [];
        const fetchImpl = async (url, init = {}) => {
            if (new URL(url).pathname === '/oauth/token') return new Response(JSON.stringify({ access_token: 'fixture-jwt', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
            const body = init.body ? JSON.parse(init.body) : null;
            if (!body || body.kind !== 'input') return new Response(JSON.stringify({ machines: [] }), { status: 200 });
            sent.push(body.value);
            if (sent.length === 1) limit.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            else task.abort('cancelled');   // the engine's own reason on Stop
            throw init.signal.reason;   // what fetch rejects with once its signal aborts
        };
        // A config of its own: the runtime keeps one service per config, so this stand-in never reaches the other checks.
        const ctx = { config: { ...config }, fetch: fetchImpl, requester: `user:${ME}`, taskId: 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RX', state: {}, signal: task.signal };
        try {
            const registry = createRegistry({ fetchImpl, log: { warn() {}, log() {} } });
            const late = await registry.run('computer_input', { machine: PC, ...CLICK }, ctx);
            const out = JSON.parse(late.text);
            assert.strictEqual(sent.length, 1, 'the click reached Bot');
            assert.strictEqual(out.uncertain, true, late.text);
            assert.strictEqual(out.receipt, undefined);
            assert.match(out.error, /may still have happened, so look before you send it again$/);
            await assert.rejects(registry.run('computer_input', { machine: PC, ...CLICK }, ctx), (err) => err === 'cancelled', 'Stop is not turned into an answer');
            assert.strictEqual(sent.length, 2);
        } finally {
            AbortSignal.timeout = realTimeout;
        }
    });

    await check('a desk on a desk host (Run): the same receipts across the session boundary', async () => {
        const run = `run:${SESSION}`;
        const ack = await pcsOf(upstream([[200, { result: 'ack', data: { done: true, action: 'click' }, delivery: 'delivered', state: 'running' }]])).input(ME, run, CLICK);
        assert.strictEqual(valid(ack.receipt).outcome, 'unverifiable');
        const held = await pcsOf(upstream([[403, { code: 'run.session.control_held', detail: 'only the current control holder may send commands' }]])).input(ME, run, CLICK);
        assert.deepStrictEqual([valid(held.receipt).outcome, held.receipt.refusal.code], ['refused', 'user_control']);
        const lost = await pcsOf(upstream([[200, { result: 'refused', code: 'run.session.host_lost', reason: 'the session\'s machine went away', state: 'ended', delivery: 'not_delivered' }]])).input(ME, run, CLICK);
        assert.deepStrictEqual([valid(lost.receipt).outcome, lost.receipt.refusal.code], ['refused', 'session_ended']);
        const late = await pcsOf(upstream([[200, { result: 'expired', state: 'running', delivery: 'uncertain' }]])).input(ME, run, CLICK);
        assert.deepStrictEqual([late.receipt, late.uncertain], [undefined, true]);
        const starting = await pcsOf(upstream([[409, { code: 'run.session.not_running', detail: 'the session\'s desk is not running yet' }]])).input(ME, run, CLICK);
        assert.deepStrictEqual([starting.receipt, starting.uncertain, starting.code], [undefined, undefined, 'run.session.not_running'], 'not a code desk.v1 names: no receipt is made up');
    });

    await check('an already-ended desk on a desk host is session_ended with its restart hint; one still starting, or a check that fails, is not', async () => {
        const run = `run:${SESSION}`;
        const notRunning = (detail) => [409, { code: 'run.session.not_running', detail }];
        // Run refuses before it sends anything, and its answer only says "not running": Run's own state says it ended.
        const up = upstream([notRunning('the session has ended')], { session: [200, { id: SESSION, state: 'ended', end_reason: 'idle' }] });
        const ended = await pcsOf(up).input(ME, run, CLICK);
        assert.deepStrictEqual([valid(ended.receipt).outcome, ended.receipt.refusal.code], ['refused', 'session_ended'], JSON.stringify(ended));
        assert.match(ended.receipt.refusal.hint, /computer_desk start/);
        assert.match(ended.error, /has ended/);
        assert.ok(!ended.uncertain);
        assert.strictEqual(up.sent.filter((x) => !x.look).length, 1, 'the input was sent once, never again');
        for (const [session, why] of [[[200, { id: SESSION, state: 'starting' }], 'still starting'], [[502, { code: 'run.upstream' }], 'the check failed'], [[200, { id: 'ses_other', state: 'ended' }], 'another session\'s answer'], [null, 'no such session']]) {
            const out = await pcsOf(upstream([notRunning('the session\'s desk is not running yet')], { session })).input(ME, run, CLICK);
            assert.deepStrictEqual([out.receipt, out.uncertain, out.code], [undefined, undefined, 'run.session.not_running'], why);
        }
    });

    await check('a take-over (Take over) is a desk.v1 refusal, user_control, on both tools and when it comes while the desk is readied', async () => {
        const taskId = 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RY';
        const answer = [200, { result: 'ack', data: { done: true, action: 'click' }, delivery: 'delivered' }];
        const refused = (out, name) => {
            assert.deepStrictEqual([valid(out.receipt).outcome, out.receipt.verified, out.receipt.refusal.code], ['refused', false, 'user_control'], name);
            assert.match(out.receipt.refusal.hint, /give it back/, name);
            assert.match(out.error, /took it over/, name);
            assert.strictEqual(out.code, 'actor.desk.person_driving', name);
            assert.ok(!out.uncertain, name);
        };
        driving.take(taskId);
        try {
            const up = upstream([answer, answer, answer]);
            refused(await pcsOf(up).input(ME, PC, CLICK, { taskId }), 'input()');
            const t = createOpenVibeTools({ config, fetchImpl: up.fetchImpl, robots: createRobots({ config, fetchImpl: up.fetchImpl, tokens }), computers: pcsOf(up), vision: async () => ({ text: 'ok', cost_usd: 0 }) });
            refused(JSON.parse(await t.call('computer_input', { machine: PC, ...CLICK }, { requester: `user:${ME}`, taskId })), 'the agents\' tool');
            const runtime = await computerInput.run({ machine: PC, ...CLICK }, { config, fetch: up.fetchImpl, requester: `user:${ME}`, taskId, state: {} });
            assert.strictEqual(runtime.isError, true);
            refused(JSON.parse(runtime.text), 'the runtime\'s tool');
            assert.strictEqual(up.sent.length, 0, 'no input reached the machine');
            // Another task's desk is not held back by this one's take-over.
            const other = await pcsOf(up).input(ME, PC, CLICK, { taskId: 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RZ' });
            assert.strictEqual(valid(other.receipt).outcome, 'unverifiable');
            assert.strictEqual(up.sent.length, 1);
        } finally { driving.give(taskId); }
        // The person takes the desk over after the runtime's own guard passed, while its desk is readied (the machine
        // list is read for desk "private"): the click is still held back, right before it would be sent.
        const up = upstream([answer]);
        const readying = async (url, init) => {
            if (new URL(url).pathname === '/api/v1/machines') driving.take(taskId);
            return up.fetchImpl(url, init);
        };
        const { deskRun } = require('../server/runtime/tools/_person');
        try {
            const late = await computerInput.run({ machine: PC, desk: 'private', ...CLICK }, { config: { ...config }, fetch: readying, requester: `user:${ME}`, taskId, state: { desks: deskRun() } });
            assert.ok(driving.is(taskId), 'the take-over came while the desk was readied');
            refused(JSON.parse(late.text), 'a take-over while the desk was readied');
            assert.strictEqual(up.sent.length, 0, 'no input reached the machine');
        } finally { driving.give(taskId); }
    });

    await check('the agents\' tool and the runtime\'s tool give the model the same receipt', async () => {
        const answer = [200, { result: 'ack', data: { done: true, action: 'click' }, delivery: 'delivered' }];
        const up = upstream([answer, answer]);
        const t = createOpenVibeTools({ config, fetchImpl: up.fetchImpl, robots: createRobots({ config, fetchImpl: up.fetchImpl, tokens }), computers: pcsOf(up), vision: async () => ({ text: 'ok', cost_usd: 0 }) });
        const agents = JSON.parse(await t.call('computer_input', { machine: PC, ...CLICK }, { requester: `user:${ME}` }));
        const runtime = await computerInput.run({ machine: PC, ...CLICK }, { config, fetch: up.fetchImpl, requester: `user:${ME}`, taskId: 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RX', state: {} });
        const fromRuntime = JSON.parse(runtime.text);
        for (const out of [agents, fromRuntime]) assert.strictEqual(valid(out.receipt).outcome, 'unverifiable');
        assert.strictEqual(up.sent.length, 2);
        const defs = await t.definitions({ requester: `user:${ME}` });
        const def = defs.find((d) => d.function.name === 'computer_input');
        assert.ok(def, 'offered with the screen');
        assert.strictEqual(def.function.description, computerInput.description, 'one description for both');
        assert.match(computerInput.description, /unverifiable.*refused.*uncertain/);
    });

    done();
})();
