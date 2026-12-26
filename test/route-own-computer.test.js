'use strict';
/**
 * The route always finds a way (plan §AD.17; the owner, 11-17: "it can use different harnesses … smart … it can use
 * Actor"). Actor's loop ends on OpenVibe's spent free allowance (Exchange's 402) and no key of the person's answered:
 * when one of their computers is online, the same task goes there through Codes and succeeds, saying which computer
 * took it and why; with no computer online, or a computer that cannot take it, the task fails with the allowance's own
 * words; another failure is never rerouted.
 *   node test/route-own-computer.test.js
 */
const assert = require('assert');
const crypto = require('node:crypto');
const { boot, check, done } = require('./helpers/boot');
const a2a = require('../server/connections/a2a');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const SPENT = 'OpenVibe.Exchange HTTP 402: The free AI allowance for usr_01KKT9AC60KM7CRTB3WN1Z8P56 is spent, and the calling service has no budget to cover this run.';

(async () => {
    const state = { loop: 'spent', machines: [{ id: 'dev_1', name: 'Studio PC', online: true }], codes: 'ok', codesAsked: [], loopChoices: [] };
    const t = await boot({
        env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        loop: {
            close: async () => {},
            run: async ({ day, taskId }) => {
                if (day) state.loopChoices.push(await day.modelChoice(taskId));
                if (state.loop === 'spent') throw Object.assign(new Error(SPENT), { status: 402, code: 'actor.provider.error' });
                if (state.loop === 'budget') throw Object.assign(new Error('Run budget reached.'), { status: 402, code: 'actor.provider.error' });
                if (state.loop === 'broken') throw Object.assign(new Error('upstream broke'), { status: 500, code: 'actor.provider.error' });
                return { text: 'Done.', sources: [], evidence: [], model: 'fake' };
            },
        },
        adapters: {
            checkers: { local: async () => ({ text: '{"ok":true,"reason":"answers"}', cost_usd: 0 }) },
            run: {
                codes: async (args) => {
                    state.codesAsked.push(args.task);
                    if (state.codes === 'fail') throw new Error('No machine of yours took the task in time.');
                    if (state.codes === 'cancelled') throw Object.assign(new Error('The task was cancelled. https://openvibe.codes/run/tasks/tsk_01M4XENCR31NXDJQYDCCW2J9R9'), { code: 'actor.agent.failed', handoff: { state: 'cancelled', task_id: 'tsk_01M4XENCR31NXDJQYDCCW2J9R9', url: 'https://openvibe.codes/run/tasks/tsk_01M4XENCR31NXDJQYDCCW2J9R9' } });
                    return { text: 'Three GPU rentals: A, B, C.', sources: [], model: 'claude-code' };
                },
            },
        },
        bot: { computers: { enabled: true, mine: async () => state.machines } },
    });
    try {
        const ada = t.network.addUser('ada');
        const create = async (task) => (await t.get('/api/v1/tasks', { as: ada, json: { task }, headers: SAME })).json().id;
        const resultOf = (row) => (typeof row.result === 'string' ? JSON.parse(row.result) : row.result);

        await check('free AI spent, a computer online: that computer takes the same task, and says so', async () => {
            const row = await t.waitFor(await create('Find me three cheap GPU rentals'));
            assert.strictEqual(row.state, 'succeeded', row.error_detail);
            const r = resultOf(row);
            assert.deepStrictEqual([r.answer, r.agent, r.route], ['Three GPU rentals: A, B, C.', 'codes', { road: 'own-computer', where: 'Studio PC', because: 'the free AI was used up' }]);
            assert.deepStrictEqual(state.codesAsked, ['Find me three cheap GPU rentals'], 'the same words');
            const events = await t.ctx.s.db.query('SELECT payload FROM task_events WHERE task_id = $1', [row.id]).catch(() => null);
            if (events && events.rows) assert.ok(events.rows.some((e) => /free AI is used up for today, so Studio PC takes it/.test(JSON.stringify(e.payload))), 'the timeline says which road and why');
        });

        await check('no computer online, or one that cannot take it: the allowance\'s own words', async () => {
            state.machines = [{ id: 'dev_1', name: 'Studio PC', online: false }];
            let row = await t.waitFor(await create('Plan my week'));
            assert.strictEqual(row.state, 'failed');
            assert.match(row.error_detail, /free AI allowance/);
            state.machines = [{ id: 'dev_1', name: 'Studio PC', online: true }]; state.codes = 'fail';
            row = await t.waitFor(await create('Plan my week again'));
            assert.strictEqual(row.state, 'failed');
            assert.match(row.error_detail, /free AI allowance/, 'the first failure stands');
        });

        await check('a task the computer took and then cancelled there ends cancelled with its link, not failed', async () => {
            state.machines = [{ id: 'dev_1', name: 'Studio PC', online: true }]; state.codes = 'cancelled'; state.codesAsked = [];
            const row = await t.waitFor(await create('Plan my month'));
            assert.strictEqual(row.state, 'cancelled', row.error_detail || row.error_code);
            assert.deepStrictEqual(resultOf(row).handoff, { to: 'codes', state: 'cancelled', task_id: 'tsk_01M4XENCR31NXDJQYDCCW2J9R9', url: 'https://openvibe.codes/run/tasks/tsk_01M4XENCR31NXDJQYDCCW2J9R9', stop: true });
            assert.deepStrictEqual(state.codesAsked, ['Plan my month'], 'asked once, never again');
        });

        await check('Chat mode (one model) finds a way too: the free AI spent, a computer online takes it', async () => {
            state.machines = [{ id: 'dev_1', name: 'Studio PC', online: true }]; state.codes = 'ok'; state.codesAsked = [];
            t.providers.reset(); t.providers.state.runtime = 'spent';
            const r = await t.get('/api/v1/tasks', { as: ada, json: { task: 'Say hello in French', engine: { kind: 'model' } }, headers: SAME });
            assert.ok(r.status < 300, r.text);
            const row = await t.waitFor(r.json().id);
            t.providers.reset();
            assert.strictEqual(row.state, 'succeeded', row.error_detail);
            assert.deepStrictEqual(resultOf(row).route, { road: 'own-computer', where: 'Studio PC', because: 'the free AI was used up' });
            assert.deepStrictEqual(state.codesAsked, ['Say hello in French']);
        });

        await check('a chosen model is not replaced by Codes on a spent allowance, before or after the turn', async () => {
            state.machines = [{ id: 'dev_1', name: 'Studio PC', online: true }]; state.codes = 'ok'; state.codesAsked = [];
            state.loop = 'spent';
            const { allowanceFor, chat, ownKeyFor } = t.ctx.models;
            let keyLookups = 0;
            t.ctx.models.chat = async () => { throw Object.assign(new Error(SPENT), { code: 'ai.allowance_spent' }); };
            t.ctx.models.ownKeyFor = async () => { keyLookups++; return null; };
            try {
                for (const [kind, left] of [['model', null], ['agent', null], ['agent', 0]]) {
                    t.ctx.models.allowanceFor = async () => left == null ? null : { left, unlimited: false };
                    const r = await t.get('/api/v1/tasks', { as: ada, json: { task: 'Say hello in French', engine: { kind, model: 'example/brain' } }, headers: SAME });
                    assert.ok(r.status < 300, r.text);
                    const row = await t.waitFor(r.json().id);
                    assert.strictEqual(row.state, 'failed', kind + ': no alternate engine');
                    assert.match(row.error_detail, /free AI allowance/);
                    assert.deepStrictEqual(state.codesAsked, []);
                    assert.strictEqual(keyLookups, 0);
                }
            } finally {
                Object.assign(t.ctx.models, { allowanceFor, chat, ownKeyFor });
            }
        });

        await check('a scheduled goal keeps an explicit brain, and an Auto goal can use its allowed key', async () => {
            const { allowanceFor, ownKeyFor, withChoice } = t.ctx.models;
            const choices = [];
            let allowanceReads = 0, keyReads = 0;
            state.codes = 'ok'; state.codesAsked = []; state.loop = 'ok';
            t.ctx.models.allowanceFor = async () => { allowanceReads++; return { left: 0 }; };
            t.ctx.models.ownKeyFor = async (requester) => {
                keyReads++;
                return { subject: requester.slice(5), provider: 'link' };
            };
            t.ctx.models.withChoice = (choice, fn) => { choices.push(choice); return withChoice(choice, fn); };
            try {
                for (const [name, brain, expected] of [
                    ['brain-pin', 'example/goal-brain@v1', { model: 'example/goal-brain@v1' }],
                    ['brain-key', 'own:anthropic', { provider: 'anthropic', model: null }],
                    ['brain-auto', 'auto', { provider: 'link', model: null }],
                ]) {
                    const person = t.network.addUser(name);
                    const api = (suffix, json) => t.get('/api/v1/me/actor' + suffix, { as: person, json, headers: SAME });
                    const goal = await api('/goals', { text: 'Research a useful topic', lane: 'brief_me' });
                    assert.strictEqual(goal.status, 201, goal.text);
                    // An already saved goal choice, independent of the catalog's current availability.
                    await t.ctx.s.db.query('UPDATE actor_day_goals SET brain_override=$2 WHERE id=$1', [goal.json().id, brain]);
                    const resumed = await api('/resume', {});
                    assert.strictEqual(resumed.status, 200, resumed.text);
                    const ids = await t.ctx.day.tick();
                    assert.strictEqual(ids.length, 1, 'the goal starts once');
                    const row = await t.waitFor(ids[0]);
                    assert.strictEqual(row.state, 'succeeded', row.error_detail);
                    const forPerson = choices.filter((choice) => choice?.subject === person.subject);
                    assert.ok(forPerson.length > 0, 'the loop actually gets that choice');
                    assert.deepStrictEqual(forPerson.map(({ subject, ...chosen }) => chosen), forPerson.map(() => expected));
                    assert.deepStrictEqual(state.loopChoices.find((choice) => choice?.subject === person.subject),
                        { subject: person.subject, ...expected }, 'the choice at a Day model call agrees with preflight');
                    assert.deepStrictEqual([allowanceReads, keyReads], brain === 'auto' ? [1, 1] : [0, 0]);
                    await api('/pause', {});
                }
                assert.deepStrictEqual(state.codesAsked, []);
            } finally {
                Object.assign(t.ctx.models, { allowanceFor, ownKeyFor, withChoice });
            }
        });

        await check('an explicit Auto can use Codes before or after the loop despite a pinned operator default', async () => {
            const savedModel = t.config.ai.models.smart;
            const { allowanceFor, ownKeyFor, withChoice, chat } = t.ctx.models;
            t.config.ai.models.smart = 'example/operator-pin';
            state.codes = 'ok'; state.codesAsked = []; state.loop = 'spent';
            t.ctx.models.ownKeyFor = async () => null;
            const request = async (engine) => {
                const r = await t.get('/api/v1/tasks', { as: ada, json: { task: 'Say hello in French', engine }, headers: SAME });
                assert.ok(r.status < 300, r.text);
                return t.waitFor(r.json().id);
            };
            let allowanceReads = 0;
            try {
                t.ctx.models.allowanceFor = async () => { allowanceReads++; return { left: 0 }; };
                const pinned = await request({ kind: 'agent' });
                assert.strictEqual(pinned.state, 'failed', 'without an override the operator pin is kept');
                assert.deepStrictEqual([allowanceReads, state.codesAsked.length], [0, 0]);
                for (const left of [0, 50000]) {
                    t.ctx.models.allowanceFor = async () => { allowanceReads++; return { left }; };
                    const automatic = await request({ kind: 'agent', model: 'openvibe/auto' });
                    assert.strictEqual(automatic.state, 'succeeded', automatic.error_detail);
                    assert.strictEqual(resultOf(automatic).route.road, 'own-computer');
                }
                let model;
                t.ctx.models.withChoice = (choice, fn) => { model = choice?.model; return withChoice(choice, fn); };
                t.ctx.models.chat = async () => { throw Object.assign(new Error(SPENT), { code: 'ai.allowance_spent' }); };
                const standalone = await request({ kind: 'model', model: 'openvibe/auto' });
                assert.strictEqual(model, 'openvibe/auto', 'the standalone one-model engine sent Auto too');
                assert.strictEqual(standalone.state, 'succeeded', standalone.error_detail);
                assert.strictEqual(resultOf(standalone).route.road, 'own-computer');
                assert.deepStrictEqual([allowanceReads, state.codesAsked.length], [2, 3]);
            } finally {
                t.config.ai.models.smart = savedModel;
                Object.assign(t.ctx.models, { allowanceFor, ownKeyFor, withChoice, chat });
            }
        });

        await check('an outside agent with no OpenVibe allowance stays on its selected A2A route', async () => {
            const { allowanceFor, ownKeyFor } = t.ctx.models;
            const sendTask = a2a.sendTask, asked = [];
            const modelRequests = t.providers.requests.length;
            let allowanceReads = 0, keyReads = 0;
            state.codes = 'ok'; state.codesAsked = [];
            t.ctx.models.allowanceFor = async () => { allowanceReads++; return { left: 0 }; };
            t.ctx.models.ownKeyFor = async () => { keyReads++; return null; };
            a2a.sendTask = async (url, opts) => {
                asked.push([url, opts.text]);
                return { state: 'completed', text: 'Answer from the outside agent', card: { name: 'Outside' } };
            };
            try {
                const url = 'https://fixture.invalid/outside';
                const r = await t.get('/api/v1/tasks', { as: ada, json: { task: 'Say hello in French', engine: { kind: 'a2a', url } }, headers: SAME });
                assert.ok(r.status < 300, r.text);
                const row = await t.waitFor(r.json().id);
                assert.strictEqual(row.state, 'succeeded', row.error_detail);
                assert.deepStrictEqual([resultOf(row).agent, resultOf(row).answer], ['a2a', 'Answer from the outside agent']);
                assert.deepStrictEqual(asked, [[url, 'Say hello in French']]);
                assert.deepStrictEqual([allowanceReads, keyReads, state.codesAsked.length], [0, 0, 0]);
                assert.strictEqual(t.providers.requests.length, modelRequests, 'no model call even to classify this outside agent task');
            } finally {
                Object.assign(t.ctx.models, { allowanceFor, ownKeyFor });
                a2a.sendTask = sendTask;
            }
        });

        await check('a run budget refusal is not a spent allowance', async () => {
            state.loop = 'budget'; state.codesAsked = [];
            const row = await t.waitFor(await create('Budgeted turn'));
            assert.strictEqual(row.state, 'failed');
            assert.match(row.error_detail, /Run budget reached/);
            assert.deepStrictEqual(state.codesAsked, []);
        });

        await check('another failure is never rerouted', async () => {
            state.codes = 'ok'; state.loop = 'broken'; state.codesAsked = [];
            const row = await t.waitFor(await create('Say hi'));
            assert.strictEqual(row.state, 'failed');
            assert.deepStrictEqual(state.codesAsked, []);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
