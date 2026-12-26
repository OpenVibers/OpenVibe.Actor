'use strict';
/**
 * A Codes task Actor handed on but did not see end (plan card 17, AW-05; tasks/handoff.js): past Actor's own time the
 * machine is still on it, or Codes' state is not known. Actor's run ends, but the work is not finished, so the task's
 * result says so (result.unfinished, result.handoff with the follow link), the chat turn and the task page show "Not
 * finished" with that link, the sidebar marks the chat, no "done" notice goes out, and the router path never checks a
 * follow link or hands the same task to another agent. A Codes task that did end is shown as before.
 *   node test/codes-unfinished.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createCodes } = require('../server/agents/codes');
const handoffs = require('../server/tasks/handoff');
const crypto = require('crypto');
const { RECOVERY, recoveryUnsure } = require('../server/runtime/checkpoint-state');

const SAME = { 'sec-fetch-site': 'same-origin' };
const CODES_TASK = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
const PAGE = `https://openvibe.codes/run/tasks/${CODES_TASK}`;

(async () => {
    await check('the Codes adapter, past Actor\'s time, answers the live page with the hand-off it did not see end', async () => {
        let clock = 0;
        const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        const fetchImpl = async (url, init = {}) => {
            const u = new URL(url);
            if (u.pathname === '/api/v1/tasks' && init.method === 'POST') return reply(201, { task: { id: CODES_TASK, state: 'queued', url: PAGE }, created: true });
            if (u.pathname === `/api/v1/tasks/${CODES_TASK}`) { clock = 1e9; return reply(200, { id: CODES_TASK, state: 'running', url: PAGE }); }
            return reply(404, {});
        };
        const codes = createCodes({
            config: { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 180_000, services: { codesUrl: 'http://codes.test' } },
            fetchImpl, tokens: { authHeaders: async () => ({}) }, sleep: async () => {}, pollMs: 0, now: () => clock,
        });
        const out = await codes.adapter({ task: 'In https://github.com/octocat/Hello-World, fix the README.', requester: 'user:usr_01M4W5JBFEG3QG9ER8W1A2K0RX', taskId: 'act_1', emit: async () => {} });
        assert.match(out.text, /not done yet/);
        assert.deepStrictEqual(out.handoff, { state: 'running', task_id: CODES_TASK, url: PAGE });
        assert.deepStrictEqual(handoffs.unfinishedOf(out), { to: 'codes', state: 'running', task_id: CODES_TASK, url: PAGE });
        assert.strictEqual(handoffs.unfinishedOf({ handoff: { state: 'succeeded', task_id: CODES_TASK, url: PAGE } }), null, 'an ended task is not unfinished');
        assert.strictEqual(handoffs.unfinishedOf({ handoff: { state: 'running', url: 'javascript:alert(1)' } }), null, 'no follow link but a web address');
        assert.strictEqual(handoffs.unfinishedOf({ handoff: { state: 'weird', url: PAGE } }).state, 'unknown', 'a state Actor does not know is unknown');
    });

    // The one loop (production: ACTOR_UNIFIED_CODE_RUNS on): codes_task's data.handoff in the run's ledger.
    let handoff = null, stepOk = true, runThrows = null, runEvents = [], reviseWaits = null, runSignal = null;
    const notices = [];
    const stops = [];
    let stopSays = 'cancelled';
    const loop = {
        async run({ signal, emit }) {
            runSignal = signal;
            if (runThrows) {
                for (const e of runEvents) await emit(e);
                throw runThrows;
            }
            const items = handoff ? [{ id: 'E1', tool: 'codes_task', text: 'Your machine is working on it.', data: { sources: [PAGE], model: 'openvibe-codes', handoff } }] : [];
            return {
                text: handoff ? 'I handed it to your machine. [E1]' : 'Done on your machine.',
                evidence: [], sources: [], family: 'deepseek',
                brain: { steps: [{ tool: 'codes_task', ok: stepOk }] },
                state: { ledger: { items } },
            };
        },
        async close() {},
        // A failed check's escalation finds no rung; a revision changes nothing, or (reviseWaits) waits for the Stop and
        // then throws a fresh error, as a model call cut by the Stop does.
        async escalate() { return null; },
        async revise(prev) {
            if (!reviseWaits) return prev;
            reviseWaits();
            await new Promise((resolve) => (runSignal.aborted ? resolve() : runSignal.addEventListener('abort', resolve, { once: true })));
            throw new Error('This operation was aborted');
        },
    };
    const t = await boot({ loop, notifier: { taskEnded: async (n) => { notices.push(n); }, needsYou: async () => {} } });
    // The Stop passed on to a Codes task by the engine itself (a link the run's ledger does not hold): a stand-in for codes.stop.
    t.ctx.adapters.stop = { codes: async (args) => { stops.push(args); return stopSays ? { state: stopSays } : null; } };
    try {
        const person = t.network.addUser('coder');
        t.providers.state.cls = 'code';
        const start = async (task) => {
            const r = await t.get('/api/v1/tasks', { as: person, headers: SAME, json: { task, level: 'full' } });
            assert.strictEqual(r.status, 201, r.text);
            return t.waitFor(r.json().id);
        };

        await check('a hand-off still running when Actor\'s time ran out is not finished: result, chat turn, sidebar, task page', async () => {
            handoff = { state: 'running', task_id: CODES_TASK, url: PAGE };
            const row = await start('Fix the README in https://github.com/octocat/Hello-World');
            assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
            assert.strictEqual(row.result.unfinished, true);
            assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'running', task_id: CODES_TASK, url: PAGE });
            const api = (await t.get(`/api/v1/tasks/${row.id}`, { as: person })).json();
            assert.strictEqual(api.result.unfinished, true, 'the task API says so too');
            const chat = await t.get(`/chat/${row.id}`, { as: person });
            assert.strictEqual(chat.status, 200);
            assert.match(chat.text, /<b>Not finished\.<\/b> Your machine is still working on it\./);
            assert.ok(chat.text.includes(`<a class="ct-follow" href="${PAGE}"`), 'the turn links the Codes task to follow');
            assert.match(chat.text, /<span class="ovk-sidebar-m">Not finished<\/span>/, 'the sidebar marks the chat');
            const page = await t.get(`/tasks/${row.id}`, { as: person });
            assert.match(page.text, /<span class="pill pill-unfinished">Not finished<\/span>/);
            assert.ok(!page.text.includes('<span class="pill pill-succeeded">Done</span>'), 'never "Done"');
            assert.ok(!notices.some((n) => n.taskId === row.id), 'no "done" notice for work that is not done');
        });

        await check('a hand-off whose state is not known says so', async () => {
            handoff = { state: 'unknown', task_id: CODES_TASK, url: PAGE };
            const row = await start('Fix the docs in https://github.com/octocat/Hello-World');
            assert.deepStrictEqual([row.result.unfinished, row.result.handoff.state], [true, 'unknown']);
            const chat = await t.get(`/chat/${row.id}`, { as: person });
            assert.match(chat.text, /It is not known right now whether your machine finished it\./);
        });

        await check('on the one loop, a start Codes never confirmed (a step that is not ok) stays open and linked, not "did not run"', async () => {
            handoff = { state: 'unknown', task_id: null, url: 'https://openvibe.codes/run' };
            stepOk = false;
            try {
                const row = await start('Fix the lint in https://github.com/octocat/Hello-World');
                assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
                assert.notStrictEqual(row.error_code, 'actor.codes.not_run');
                assert.deepStrictEqual([row.result.unfinished, row.result.handoff.state, row.result.handoff.url], [true, 'unknown', 'https://openvibe.codes/run']);
                const chat = await t.get(`/chat/${row.id}`, { as: person });
                assert.match(chat.text, /It is not known right now whether your machine finished it\./);
            } finally { stepOk = true; }
            handoff = null;
            stepOk = false;
            try {
                const row = await start('Fix the types in https://github.com/octocat/Hello-World');
                assert.deepStrictEqual([row.state, row.error_code], ['failed', 'actor.codes.not_run'], 'no hand-off at all: Codes never took it, as before');
            } finally { stepOk = true; }
        });

        await check('on the one loop, a Codes task cancelled on the machine ends cancelled with its link, never "did not run"', async () => {
            handoff = { state: 'cancelled', task_id: CODES_TASK, url: PAGE };
            stepOk = false;
            try {
                const row = await start('Fix the build in https://github.com/octocat/Hello-World');
                assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
                assert.notStrictEqual(row.error_code, 'actor.codes.not_run');
                assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'cancelled', task_id: CODES_TASK, url: PAGE, stop: true });
                const api = (await t.get(`/api/v1/tasks/${row.id}`, { as: person })).json();
                assert.strictEqual(api.result.handoff.url, PAGE, 'the task API keeps the link');
            } finally { stepOk = true; handoff = null; }
        });

        await check('on the one loop, an answer that fails its check still keeps the open Codes link: not finished, never "ungrounded"', async () => {
            handoff = { state: 'running', task_id: CODES_TASK, url: PAGE };
            t.providers.state.checkOk = false;
            try {
                const row = await start('Fix the flaky test in https://github.com/octocat/Hello-World');
                assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
                assert.notStrictEqual(row.error_code, 'actor.check.ungrounded');
                assert.deepStrictEqual([row.result.unfinished, row.result.handoff.state, row.result.handoff.url], [true, 'running', PAGE]);
                assert.strictEqual(row.result.checked, false);
                assert.ok(!row.result.answer.includes('I handed it to your machine'), 'the refused answer is never delivered');
                assert.match(row.result.answer, /failed its check/);
            } finally { t.providers.state.checkOk = true; handoff = null; }
        });

        await check('on the one loop, a Stop during the check\'s revision keeps the open Codes link on the cancelled task (Codes does not answer the Stop)', async () => {
            handoff = { state: 'running', task_id: CODES_TASK, url: PAGE };
            stopSays = null;
            t.providers.state.checkOk = false;
            const revising = new Promise((resolve) => { reviseWaits = resolve; });
            try {
                const r = await t.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the docs build in https://github.com/octocat/Hello-World', level: 'full' } });
                const id = r.json().id;
                await revising;
                assert.strictEqual((await t.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME })).status, 202);
                const row = await t.waitFor(id, ['cancelled', 'failed', 'succeeded']);
                assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
                assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'running', task_id: CODES_TASK, url: PAGE, stop: true }, 'still running as last known: never said stopped');
            } finally { t.providers.state.checkOk = true; reviseWaits = null; handoff = null; stopSays = 'cancelled'; }
        });

        await check('on the one loop, "Stop the task" after an interruption (no Stop signal) keeps the Codes link', async () => {
            runThrows = Object.assign(new Error('the person stopped the task after it was interrupted mid-action'), { code: 'actor.task.cancelled', handoff: { to: 'codes', state: 'running', task_id: CODES_TASK, url: PAGE } });
            try {
                const row = await start('Fix the release notes in https://github.com/octocat/Hello-World');
                assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
                assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'running', task_id: CODES_TASK, url: PAGE, stop: true });
            } finally { runThrows = null; }
        });

        // The run a restart cut holds no Codes answer in its ledger (the loop had not recorded it), but the row's own events
        // name the task Codes took: "Stop the task" there must still reach it, never cancel without the link (point 3).
        await check('"Stop the task" on a resumed run whose ledger has no Codes result finds the link in the row\'s events and passes the Stop on', async () => {
            runThrows = Object.assign(new Error('the person stopped the task after it was interrupted mid-action'), { code: 'actor.task.cancelled' });
            runEvents = [{ step: 'tool_call', tool: 'codes.task.start', input: 'https://github.com/octocat/Hello-World' }, { step: 'tool_result', tool: 'codes.task.start', text: `Your machine is working on it: ${PAGE}` }];
            stops.length = 0;
            try {
                stopSays = 'cancelled';
                let row = await start('Fix the wiki in https://github.com/octocat/Hello-World');
                assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
                assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'cancelled', task_id: CODES_TASK, url: PAGE, stop: true });
                assert.deepStrictEqual(stops.map((a) => [a.taskId, a.requester.startsWith('user:')]), [[CODES_TASK, true]], 'the Stop reached the Codes task');
                stops.length = 0;
                stopSays = 'queued';   // Codes has only reserved it: not said stopped
                row = await start('Fix the wiki again in https://github.com/octocat/Hello-World');
                assert.deepStrictEqual([row.state, row.result.handoff.state, row.result.handoff.stop], ['cancelled', 'queued', true]);
                assert.strictEqual(stops.length, 1);
                stopSays = null;        // Codes never answered
                row = await start('Fix the wiki a third time in https://github.com/octocat/Hello-World');
                assert.strictEqual(row.result.handoff.state, 'unknown', 'no answer is not a stop');
                assert.strictEqual(row.result.handoff.task_id, CODES_TASK);
                // A run with no Codes start in its events passes nothing on.
                runEvents = [];
                stops.length = 0;
                row = await start('Fix the readme in https://github.com/octocat/Hello-World');
                assert.deepStrictEqual([row.state, row.result], ['cancelled', null]);
                assert.strictEqual(stops.length, 0);
            } finally { runThrows = null; runEvents = []; stopSays = 'cancelled'; }
        });

        await check('a Stop between steps passes on to the Codes task an earlier step left, and keeps what Codes answers', async () => {
            handoff = { state: 'running', task_id: CODES_TASK, url: PAGE };
            t.providers.state.checkOk = false;
            stops.length = 0;
            const revising = new Promise((resolve) => { reviseWaits = resolve; });
            try {
                const r = await t.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the site build in https://github.com/octocat/Hello-World', level: 'full' } });
                const id = r.json().id;
                await revising;
                assert.strictEqual((await t.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME })).status, 202);
                const row = await t.waitFor(id, ['cancelled', 'failed', 'succeeded']);
                assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
                assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'cancelled', task_id: CODES_TASK, url: PAGE, stop: true });
                assert.deepStrictEqual(stops.map((a) => a.taskId), [CODES_TASK]);
            } finally { t.providers.state.checkOk = true; reviseWaits = null; handoff = null; }
        });

        await check('a Codes task that ended is shown as before', async () => {
            handoff = { state: 'succeeded', task_id: CODES_TASK, url: PAGE };
            let row = await start('Fix the tests in https://github.com/octocat/Hello-World');
            assert.strictEqual(row.result.unfinished, undefined);
            handoff = null;
            row = await start('Fix the lint in https://github.com/octocat/Hello-World');
            assert.strictEqual(row.result.unfinished, undefined);
            const chat = await t.get(`/chat/${row.id}`, { as: person });
            assert.ok(!chat.text.includes('ct-unfinished'));
            assert.ok(notices.some((n) => n.taskId === row.id && n.state === 'succeeded'), 'done work is still announced');
        });

        // Your tasks and the follow-ups list read the same result: a run Actor did not see end is never "Done" there.
        const rowOf = (text, id) => { const m = new RegExp(`<li class="tk-row"><a href="/tasks/${id}">[\\s\\S]*?</li>`).exec(text); return m ? m[0] : null; };
        handoff = null;
        const finished = await start('Fix the typo in https://github.com/octocat/Hello-World');
        handoff = { state: 'running', task_id: CODES_TASK, url: PAGE };
        const open = await start('Fix the CI in https://github.com/octocat/Hello-World');
        assert.deepStrictEqual([finished.result.unfinished, open.result.unfinished], [undefined, true]);

        await check('all-row-unfinished: Your tasks (All) says "Not finished" for it, "Done" for work that ended', async () => {
            const list = (await t.get('/tasks', { as: person })).text;
            const row = rowOf(list, open.id);
            assert.ok(row, 'the task is listed');
            assert.ok(row.includes('<span class="tk-state tk-unfinished"><i aria-hidden="true"></i>Not finished</span>'), row);
            assert.ok(!row.includes('Done'), 'never "Done"');
            assert.ok(rowOf(list, finished.id).includes('<span class="tk-state tk-ok"><i aria-hidden="true"></i>Done</span>'), 'ended work is still Done');
        });

        await check('done-filter-excludes-unfinished: Your tasks (Done) leaves it out and keeps work that ended', async () => {
            const list = (await t.get('/tasks?show=done', { as: person })).text;
            assert.strictEqual(rowOf(list, open.id), null, 'not under Done');
            assert.ok(rowOf(list, finished.id), 'ended work is under Done');
        });

        await check('follow-up-status: the follow-ups under an answer say "Not finished" for it', async () => {
            const r = await t.get(`/tasks/${finished.id}/follow-up`, { as: person, headers: SAME, form: { task: 'And fix the CI too.' } });
            assert.strictEqual(r.status, 303, r.text);
            const kid = await t.waitFor(/tsk_\w+/.exec(r.headers.get('location'))[0]);
            assert.deepStrictEqual([kid.state, kid.result.unfinished], ['succeeded', true], kid.error_detail || kid.error_code);
            const page = (await t.get(`/tasks/${finished.id}`, { as: person })).text;
            const item = new RegExp(`<a href="/tasks/${kid.id}">And fix the CI too\\.</a> <span class="pill pill-(\\w+)">([^<]*)</span>`).exec(page);
            assert.ok(item, 'the follow-up is listed');
            assert.deepStrictEqual([item[1], item[2]], ['unfinished', 'Not finished']);
        });
    } finally {
        await t.close();
    }

    // The router path (ACTOR_UNIFIED_CODE_RUNS off): the codes agent's own answer.
    let codesCalls = 0, checks = 0;
    const r = await boot({
        env: { ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_UNIFIED_CODE_RUNS: '0' },
        adapters: {
            checkers: {
                openai: async () => { checks++; return { text: '{"ok":false,"reason":"a link is not the change"}', cost_usd: 0 }; },
                deepseek: async () => { checks++; return { text: '{"ok":false,"reason":"a link is not the change"}', cost_usd: 0 }; },
            },
            run: {
                codes: async () => {
                    codesCalls++;
                    return { text: `Your machine is working on it, and it is not done yet. [the task on OpenVibe.Codes](${PAGE})`, sources: [PAGE], model: 'openvibe-codes', handoff: { state: 'running', task_id: CODES_TASK, url: PAGE } };
                },
            },
        },
    });
    try {
        const person = r.network.addUser('router-coder');
        r.providers.state.cls = 'code';
        await check('on the router path the follow link is not checked, not handed on, and the task is not finished', async () => {
            const res = await r.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the README in https://github.com/octocat/Hello-World', agent: 'codes', level: 'full' } });
            assert.strictEqual(res.status, 201, res.text);
            const row = await r.waitFor(res.json().id);
            assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
            assert.deepStrictEqual([row.result.agent, row.result.unfinished, row.result.handoff.url], ['codes', true, PAGE]);
            assert.strictEqual(row.result.checked, false, 'said as not checked');
            assert.deepStrictEqual([codesCalls, checks], [1, 0], 'one hand-off, no checker, no second agent');
        });
    } finally {
        await r.close();
    }

    // A start Codes never confirmed, and a Stop: the run keeps the link (AW-05 slice, review of 51f92fed).
    let mode = 'lost', ranCodes = () => {}, unknownCalls = 0, unknownChecks = 0, otherAgent = 0;
    const repeatStops = [];
    let repeatSays = ['queued', 'cancelled'];
    const u = await boot({
        env: { ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_UNIFIED_CODE_RUNS: '0', ACTOR_TASK_TIMEOUT_MS: '10000' },
        adapters: {
            stop: { codes: async (args) => { repeatStops.push(args); return { state: repeatSays[Math.min(repeatStops.length - 1, repeatSays.length - 1)] }; } },
            checkers: {
                openai: async () => { unknownChecks++; return { text: '{"ok":true,"reason":"fine"}', cost_usd: 0 }; },
                deepseek: async () => { unknownChecks++; return { text: '{"ok":true,"reason":"fine"}', cost_usd: 0 }; },
            },
            run: {
                codes: async ({ signal }) => {
                    unknownCalls++;
                    ranCodes();
                    // 'reserved': Codes answered the Stop with the task still queued (no job yet), so it is not known stopped.
                    const reserved = mode === 'reserved';
                    const link = (state) => ({ state, task_id: state === 'unknown' && !reserved ? null : CODES_TASK, url: state === 'unknown' && !reserved ? 'https://openvibe.codes/run' : PAGE });
                    if (mode === 'machine-cancelled') throw Object.assign(new Error(`The task was cancelled: stopped on the machine. ${PAGE}`), { code: 'actor.agent.failed', handoff: link('cancelled') });
                    if (mode === 'lost') throw Object.assign(new Error('It is not known whether your machine got the task: OpenVibe.Codes did not confirm it.'), { code: 'actor.agent.failed', handoff: link('unknown') });
                    await new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })));
                    throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled', handoff: link(mode === 'cancelled' || mode === 'timeout-cancelled' ? 'cancelled' : 'unknown') });
                },
                openai: async () => { otherAgent++; return { text: 'An answer from another agent.', sources: [], model: 'x' }; },
                deepseek: async () => { otherAgent++; return { text: 'An answer from another agent.', sources: [], model: 'x' }; },
            },
        },
    });
    try {
        const person = u.network.addUser('unknown-coder');
        u.providers.state.cls = 'code';
        await check('a start Codes never confirmed stays open and linked: not failed, not done, and no other agent starts new work', async () => {
            mode = 'lost';
            const res = await u.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the README in https://github.com/octocat/Hello-World', agent: 'codes', level: 'full' } });
            assert.strictEqual(res.status, 201, res.text);
            const row = await u.waitFor(res.json().id);
            assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
            assert.strictEqual(row.result.unfinished, true);
            assert.deepStrictEqual([row.result.handoff.state, row.result.handoff.url], ['unknown', 'https://openvibe.codes/run']);
            assert.deepStrictEqual([unknownCalls, unknownChecks, otherAgent], [1, 0, 0], 'asked once, never checked, never handed to a second agent');
            const chat = await u.get(`/chat/${row.id}`, { as: person });
            assert.match(chat.text, /<b>Not finished\.<\/b> It is not known right now whether your machine finished it\./);
        });
        await check('a Codes task cancelled on the machine ends the task cancelled with its link: no second agent starts it again', async () => {
            mode = 'machine-cancelled';
            const before = [unknownCalls, otherAgent];
            const res = await u.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the CHANGELOG in https://github.com/octocat/Hello-World', agent: 'codes', level: 'full' } });
            assert.strictEqual(res.status, 201, res.text);
            const row = await u.waitFor(res.json().id);
            assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
            assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'cancelled', task_id: CODES_TASK, url: PAGE, stop: true });
            assert.deepStrictEqual([unknownCalls - before[0], otherAgent - before[1]], [1, 0], 'asked once, never handed to a second agent');
        });
        for (const [state, label] of [['cancelled', 'confirmed'], ['unknown', 'unconfirmed']]) {
            await check(`a Stop ${label} by Codes leaves the cancelled task linked to the Codes task (state ${state})`, async () => {
                mode = state;
                const running = new Promise((resolve) => { ranCodes = resolve; });
                const res = await u.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: `Fix the docs in https://github.com/octocat/Hello-World ${state}`, agent: 'codes', level: 'full' } });
                const id = res.json().id;
                await running;
                assert.strictEqual((await u.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME })).status, 202);
                const row = await u.waitFor(id, ['cancelled']);
                assert.strictEqual(row.state, 'cancelled');
                assert.strictEqual(row.result.handoff.state, state);
                assert.strictEqual(row.result.handoff.task_id, state === 'cancelled' ? CODES_TASK : null);
                assert.strictEqual(row.result.handoff.stop, true);
                assert.ok(!row.result.unfinished, 'a Stop is not an unfinished run');
                const api = (await u.get(`/api/v1/tasks/${id}`, { as: person })).json();
                assert.strictEqual(api.result.handoff.url, state === 'cancelled' ? PAGE : 'https://openvibe.codes/run', 'the task API keeps the link');
            });
        }
        // The task ran past its time while Codes never confirmed the Stop: it is not "stopped" and the link is not hidden (point 4).
        const timedOut = async (kind, task) => {
            mode = kind;
            const real = global.setTimeout;
            global.setTimeout = (fn, ms, ...rest) => real(fn, ms === 10_000 ? 1 : ms, ...rest);   // the task's own clock, without the wait
            try {
                const res = await u.get('/api/v1/tasks', { as: person, headers: SAME, json: { task, agent: 'codes', level: 'full' } });
                assert.strictEqual(res.status, 201, res.text);
                return await u.waitFor(res.json().id);
            } finally { global.setTimeout = real; }
        };
        await check('at the time limit, a Stop Codes never confirmed leaves the task not finished with its link, never "was stopped"', async () => {
            const row = await timedOut('timeout-unknown', 'Fix the timeouts in https://github.com/octocat/Hello-World');
            assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
            assert.notStrictEqual(row.error_code, 'actor.task.timeout');
            assert.strictEqual(row.result.unfinished, true);
            assert.deepStrictEqual([row.result.handoff.state, row.result.handoff.stop, row.result.handoff.url], ['unknown', true, 'https://openvibe.codes/run']);
            assert.doesNotMatch(row.result.answer, /was stopped/);
            assert.match(row.result.answer, /has not confirmed that it stopped, so it may still be running/);
            const api = (await u.get(`/api/v1/tasks/${row.id}`, { as: person })).json();
            assert.strictEqual(api.state, 'succeeded');
            assert.strictEqual(api.result.handoff.url, 'https://openvibe.codes/run', 'the task API shows the link');
            const page = await u.get(`/tasks/${row.id}`, { as: person });
            assert.match(page.text, /Actor asked your machine to stop it, but OpenVibe\.Codes has not confirmed that it stopped\./);
        });
        await check('at the time limit, a Stop Codes confirmed is said as stopped, and a task with no Codes task as before', async () => {
            const row = await timedOut('timeout-cancelled', 'Fix the limits in https://github.com/octocat/Hello-World');
            assert.deepStrictEqual([row.state, row.error_code], ['failed', 'actor.task.timeout']);
            assert.match(row.error_detail, /was stopped\. Its OpenVibe\.Codes task was cancelled on your machine: /);
        });

        // A Stop Codes answered "queued" (a reserved task has no job to cancel yet, and the submission can still launch)
        // is asked again by a repeat Stop, for the person the task is, and only while the link is open (point 2).
        await check('a repeat Stop on a task whose first Stop was not confirmed asks Codes again, only for its owner', async () => {
            mode = 'reserved';
            const running = new Promise((resolve) => { ranCodes = resolve; });
            const res = await u.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the queue in https://github.com/octocat/Hello-World', agent: 'codes', level: 'full' } });
            const id = res.json().id;
            await running;
            assert.strictEqual((await u.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME })).status, 202);
            const row = await u.waitFor(id, ['cancelled']);
            assert.deepStrictEqual([row.result.handoff.state, row.result.handoff.task_id, row.result.handoff.stop], ['unknown', CODES_TASK, true]);
            repeatStops.length = 0;
            repeatSays = ['queued', 'cancelled'];
            const other = u.network.addUser('somebody-else');
            const refused = await u.get(`/api/v1/tasks/${id}/cancel`, { as: other, method: 'POST', headers: SAME });
            assert.ok([403, 404].includes(refused.status), `another person is refused (${refused.status})`);
            assert.strictEqual(repeatStops.length, 0, 'nothing is passed on for somebody else');
            const again = await u.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME });
            assert.strictEqual(again.status, 200);
            assert.deepStrictEqual(repeatStops.map((a) => [a.taskId, a.requester.startsWith('user:')]), [[CODES_TASK, true]], 'Codes was asked again');
            assert.strictEqual(again.json().result.handoff.state, 'queued', 'still not confirmed: said as it is');
            const last = await u.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME });
            assert.strictEqual(last.json().result.handoff.state, 'cancelled');
            assert.strictEqual(repeatStops.length, 2);
            await u.get(`/api/v1/tasks/${id}/cancel`, { as: person, method: 'POST', headers: SAME });
            assert.strictEqual(repeatStops.length, 2, 'once Codes confirmed, nothing more is asked');
        });
    } finally {
        await u.close();
    }

    // Actor restarting is not a Stop (codes.js leaves the work running), so the restarted Actor must not fail the task as
    // "interrupted, ask again" without its link: asking again is a new Actor task, a new key, and a second Codes task.
    const cancels = [];
    let polling = null, settled = null;
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const realCodes = (cfg) => createCodes({
        config: { ...cfg, services: { ...cfg.services, codesUrl: 'http://codes.test' }, oauth: { clientId: 'actor', clientSecret: 's' } },
        tokens: { authHeaders: async () => ({}) }, pollMs: 0,
        fetchImpl: async (url, init = {}) => {
            const p = new URL(url).pathname;
            if (p === '/api/v1/tasks' && init.method === 'POST') return reply(201, { task: { id: CODES_TASK, state: 'running', url: PAGE }, created: true });
            if (p === `/api/v1/tasks/${CODES_TASK}/cancel`) { cancels.push(p); return reply(200, { id: CODES_TASK, state: 'cancelled', url: PAGE }); }
            if (p === `/api/v1/tasks/${CODES_TASK}`) return reply(200, { id: CODES_TASK, state: 'running', url: PAGE });
            return reply(404, {});
        },
        // The follow waits here until Actor stops.
        sleep: (ms, signal) => new Promise((resolve) => { if (polling) polling(); signal.addEventListener('abort', resolve, { once: true }); }),
    }).adapter;
    let adapter = null;
    const rs = await boot({
        env: { ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_UNIFIED_CODE_RUNS: '0' },
        adapters: { run: { codes: async (args) => { try { return await adapter(args); } finally { settled(); } } } },
    });
    try {
        adapter = realCodes(rs.config);
        const person = rs.network.addUser('restart-coder');
        rs.providers.state.cls = 'code';
        await check('a restart while the machine works keeps the Codes link: not finished, never "interrupted, ask again" (which would start it twice)', async () => {
            const following = new Promise((resolve) => { polling = resolve; });
            const ended = new Promise((resolve) => { settled = resolve; });
            const res = await rs.get('/api/v1/tasks', { as: person, headers: SAME, json: { task: 'Fix the README in https://github.com/octocat/Hello-World', agent: 'codes', level: 'full' } });
            assert.strictEqual(res.status, 201, res.text);
            const id = res.json().id;
            await following;
            await rs.ctx.engine.stop();
            await ended;
            assert.deepStrictEqual(cancels, [], 'a restart sends no cancel: the work goes on on the machine');
            // Under the resume cap the boot follows the same Codes task again (codes-approval-follow.test.js); past it, the
            // run is not followed, and it keeps its link instead.
            await rs.ctx.s.db.query('UPDATE tasks SET resumes = 2 WHERE id = $1', [id]);
            const out = await rs.ctx.engine.resumeInterrupted();
            assert.ok(!out.failed.includes(id), 'not failed as interrupted');
            assert.ok(!out.resumed.includes(id) && out.linked.includes(id), JSON.stringify(out));
            const row = await rs.waitFor(id);
            assert.strictEqual(row.state, 'succeeded', row.error_detail || row.error_code);
            assert.notStrictEqual(row.error_code, 'actor.task.interrupted');
            assert.strictEqual(row.result.unfinished, true);
            assert.deepStrictEqual(row.result.handoff, { to: 'codes', state: 'unknown', task_id: CODES_TASK, url: PAGE });
            const chat = await rs.get(`/chat/${row.id}`, { as: person });
            assert.match(chat.text, /<b>Not finished\.<\/b> It is not known right now whether your machine finished it\./);
        });
        await check('a restart before anything reached Codes (or with no page of Codes named) still fails the task as interrupted, as before', async () => {
            const store = require('../server/tasks/store');
            const open = async () => {
                const id = rs.ctx.s.newId('tsk');
                await store.insertTask(rs.ctx.s, { id, requester: `user:${person.subject}`, task: 'Fix the README in https://github.com/octocat/Hello-World', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: rs.ctx.s.iso() });
                await store.updateTask(rs.ctx.s, id, { state: 'running' });
                return id;
            };
            const never = await open();
            const elsewhere = await open();
            await store.appendEvent(rs.ctx.s, elsewhere, { kind: 'output', step: 'tool_result', tool: 'codes.task.start', text: `Sent to your machine: https://codes.example/run/tasks/${CODES_TASK}` });
            const out = await rs.ctx.engine.resumeInterrupted();
            for (const id of [never, elsewhere]) {
                assert.ok(out.failed.includes(id));
                const row = await store.getTask(rs.ctx.s, id);
                assert.deepStrictEqual([row.state, row.error_code], ['failed', 'actor.task.interrupted']);
                // Main's boot recovery (plan AW-06): a task that had started may have acted, so it asks for a check.
                assert.strictEqual(row.error_detail, RECOVERY.absent);
                assert.ok(recoveryUnsure({ code: row.error_code, detail: row.error_detail }));
            }
        });
    } finally {
        await rs.close();
    }

    // With saved steps on, the boot gives each task it cannot continue its own reason (plan AW-06); a run whose Codes task
    // is named keeps that link instead, at no checkpoint and at the resume cap alike.
    const cp = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_UNIFIED_CODE_RUNS: '0' } });
    try {
        const store = require('../server/tasks/store');
        const person = cp.network.addUser('checkpoint-coder');
        await check('with saved steps on, a restart keeps a named Codes link; any other started task fails with its reason and asks for a check', async () => {
            const open = async (fields) => {
                const id = cp.ctx.s.newId('tsk');
                await store.insertTask(cp.ctx.s, { id, requester: `user:${person.subject}`, task: 'Fix the README in https://github.com/octocat/Hello-World', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: cp.ctx.s.iso() });
                await store.updateTask(cp.ctx.s, id, { state: 'running', ...fields });
                return id;
            };
            const sent = (id) => store.appendEvent(cp.ctx.s, id, { kind: 'output', step: 'tool_result', tool: 'codes.task.start', text: `Sent to your machine: ${PAGE}` });
            const linked = await open({ resumes: 0 });
            await sent(linked);
            const plain = await open({ resumes: 0 });
            const out = await cp.ctx.engine.resumeInterrupted();
            assert.ok(out.linked.includes(linked) && !out.failed.includes(linked), 'the linked run is kept, not failed');
            const kept = await store.getTask(cp.ctx.s, linked);
            assert.strictEqual(kept.state, 'succeeded', kept.error_detail || kept.error_code);
            assert.strictEqual(kept.result.unfinished, true);
            assert.deepStrictEqual(kept.result.handoff, { to: 'codes', state: 'unknown', task_id: CODES_TASK, url: PAGE });
            assert.ok(out.failed.includes(plain));
            const lost = await store.getTask(cp.ctx.s, plain);
            assert.deepStrictEqual([lost.state, lost.error_code, lost.error_detail], ['failed', 'actor.task.interrupted', RECOVERY.absent]);
            assert.ok(recoveryUnsure({ code: lost.error_code, detail: lost.error_detail }));
        });
    } finally {
        await cp.close();
    }
    done();
})();
