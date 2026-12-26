'use strict';
/**
 * The compare pages and a Codes task Actor handed on but did not see end (plan card 17, AW-05; tasks/handoff.js): the
 * run is "succeeded" for Actor, but the work is not finished. Both compare pages (/compare/:id, the ways side by side,
 * and /tasks/:a/compare/:b, two runs) say "Not finished" with the one plain line and the follow link, never "Done"; the
 * grader never scores it as a finished answer, and the leaderboard does not count it as finished.
 *   node test/compare-unfinished.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };
const CODES_TASK = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
const PAGE = `https://openvibe.codes/run/tasks/${CODES_TASK}`;

(async () => {
    // The one loop: codes_task's data.handoff in the run's ledger, still running when Actor's time ran out.
    let handoff = null;
    const loop = {
        async run() {
            const items = handoff ? [{ id: 'E1', tool: 'codes_task', text: 'Your machine is working on it.', data: { sources: [PAGE], model: 'openvibe-codes', handoff } }] : [];
            return {
                text: handoff ? 'I handed it to your machine. [E1]' : 'Done on your machine.',
                evidence: [], sources: [], family: 'deepseek',
                brain: { steps: [{ tool: 'codes_task', ok: true }] },
                state: { ledger: { items } },
            };
        },
        async close() {},
    };
    // A comparison's coding way (engine kind harness) goes to the Codes agent: its answer carries the hand-off.
    let codesCalls = 0;
    const codes = async () => {
        codesCalls++;
        return { text: `Your machine is working on it, and it is not done yet. [the task on OpenVibe.Codes](${PAGE})`, sources: [PAGE], model: 'openvibe-codes', handoff: { state: 'running', task_id: CODES_TASK, url: PAGE } };
    };
    const checkers = { openai: async () => ({ text: '{"ok":true}', cost_usd: 0 }), deepseek: async () => ({ text: '{"ok":true}', cost_usd: 0 }) };
    const t = await boot({ loop, env: { ACTOR_CODES_URL: 'http://127.0.0.1:9' }, adapters: { checkers, run: { codes } } });
    try {
        const models = t.ctx.models;
        const graded = [];
        models.chat = async (a) => {
            if (a.json) return { text: JSON.stringify({ type: 'none', why: 'it asks for code' }), cost_usd: 0 };
            return { text: 'Here is the fixed README.', model: (models.currentChoice() || {}).model || 'openvibe/auto', cost_usd: 0.001 };
        };
        models.decide = async (body) => {
            graded.push(body);
            const answers = {};
            for (const k of Object.keys(body.questions)) answers[k] = { type: 'score', score: 3, probabilities: {}, confidence: 0.8 };
            return { answers, calibrated: true, receipt: { provider: 'gemini', model: 'gemini-decision-1', cost_usd: 0.00001 } };
        };
        const person = t.network.addUser('coder');
        t.providers.state.cls = 'code';
        const row = async (id) => { const r = await t.waitFor(id); return { ...r, result: typeof r.result === 'string' ? JSON.parse(r.result) : r.result }; };

        const compare = async () => {
            const r = await t.get('/api/v1/comparisons', { as: person, headers: SAME, json: { task: 'Fix the README in https://github.com/octocat/Hello-World', engines: [{ kind: 'harness', harness: 'claude-code' }, { kind: 'model' }] } });
            assert.strictEqual(r.status, 201, r.text);
            const cmp = r.json();
            return [cmp, await Promise.all(cmp.sides.map((x) => row(x.task_id)))];
        };
        // A coding way asks its owner first; "Always" lets the next one hand the task to Codes at once.
        const [first, [asked]] = await compare();
        assert.ok(asked.result.approval, 'the coding way asked first');
        assert.strictEqual((await t.get(`/api/v1/comparisons/${first.id}`, { as: person })).json().judged.state, 'judged');
        const yes = await t.get(`/me/approvals/${asked.result.approval.id}`, { as: person, form: { decision: 'approve_always' }, headers: SAME });
        assert.ok(yes.status < 400, yes.text);
        codesCalls = 0;
        graded.length = 0;
        let handed = null;   // the comparison whose coding way handed on: { cmp, coding, model }

        await check('the ways page: a side Actor did not see end says "Not finished" with its follow link, and is not graded', async () => {
            const [cmp, [coding, model]] = await compare();
            handed = { cmp, coding, model };
            assert.deepStrictEqual([coding.state, coding.result.unfinished, model.result.unfinished], ['succeeded', true, undefined], coding.error_detail || coding.error_code);
            assert.strictEqual(codesCalls, 1, 'one hand-off');
            const got = (await t.get(`/api/v1/comparisons/${cmp.id}`, { as: person })).json();
            assert.deepStrictEqual(got.sides.map((x) => [x.state, x.unfinished === true]), [['succeeded', true], ['succeeded', false]]);
            assert.deepStrictEqual(got.sides[0].handoff, { to: 'codes', state: 'running', task_id: CODES_TASK, url: PAGE });
            assert.strictEqual(got.judged.state, 'judged', JSON.stringify(got.judged));
            assert.deepStrictEqual(Object.keys(got.judged.scores), [model.id], 'only the finished answer is graded');
            assert.ok(!graded.some((b) => /not done yet/.test(b.input)), 'the hand-off line never reaches the grader');
            const page = (await t.get(`/compare/${cmp.id}`, { as: person })).text;
            const card = /<article class="cmp-side[^"]*is-unfinished"[^>]*>[\s\S]*?<\/article>/.exec(page);
            assert.ok(card, 'the side is marked unfinished');
            assert.match(card[0], /<span class="cmp-state">Not finished<\/span>/);
            assert.ok(!card[0].includes('>Done<'), 'never "Done"');
            assert.match(card[0], /Your machine is still working on it\. Actor has stopped following it here\./);
            assert.ok(card[0].includes(`<a class="cmp-follow" href="${PAGE}" target="_blank" rel="noopener">Follow it on OpenVibe.Codes</a>`), 'the follow link');
            assert.match(page, /class="cmp-side is-best is-succeeded"[\s\S]*?<span class="cmp-state">Done<\/span>/, 'the finished way is still Done');
        });

        await check('the leaderboard does not count it as finished', async () => {
            const b = (await t.get('/api/v1/engines/leaderboard?mine=1', { as: person })).json();
            const coding = b.engines.find((x) => x.engine && x.engine.kind === 'harness');
            const model = b.engines.find((x) => x.engine && x.engine.kind === 'model');
            assert.deepStrictEqual([coding.runs, coding.finished], [2, 1], 'the asking run ended; the hand-off did not');
            assert.deepStrictEqual([model.runs, model.finished], [2, 2]);
        });

        await check('a grading the previous release stored (it scored the hand-off line and made it best) shows no score, no "Best" and counts nowhere', async () => {
            const board = async () => (await t.get('/api/v1/engines/leaderboard?mine=1', { as: person })).json().engines;
            const before = await board();
            const { cmp, coding, model } = handed;
            // What the release running now writes: every succeeded side with an answer is graded, the hand-off line too.
            const now = (await t.get(`/api/v1/comparisons/${cmp.id}`, { as: person })).json().judged;
            assert.deepStrictEqual(Object.keys(now.scores), [model.id]);
            const old = { ...now, scores: { ...now.scores, [coding.id]: { score: 3.9, confidence: 0.9 } }, winner: coding.id, tie: false };
            await t.ctx.s.db.query('UPDATE actor_comparisons SET judged = $2::jsonb WHERE id = $1', [cmp.id, JSON.stringify(old)]);
            const got = (await t.get(`/api/v1/comparisons/${cmp.id}`, { as: person })).json();
            const side = got.sides.find((x) => x.task_id === coding.id);
            assert.deepStrictEqual([side.unfinished, side.score, side.won], [true, undefined, undefined], 'no score, never the best');
            assert.deepStrictEqual([got.judged.winner, Object.keys(got.judged.scores), got.sides.find((x) => x.task_id === model.id).won], [model.id, [model.id], true], 'the best is read again from the answers that finished');
            const page = (await t.get(`/compare/${cmp.id}`, { as: person })).text;
            const card = /<article class="cmp-side[^"]*is-unfinished"[^>]*>[\s\S]*?<\/article>/.exec(page)[0];
            assert.ok(!/is-best|cmp-best|cmp-score/.test(card), card);
            assert.deepStrictEqual(await board(), before, 'its old score and win count nowhere');
        });

        await check('the two-runs page: "Not finished" with its follow link, and the state in words', async () => {
            const start = async (task) => {
                const r = await t.get('/api/v1/tasks', { as: person, headers: SAME, json: { task, level: 'full' } });
                assert.strictEqual(r.status, 201, r.text);
                return row(r.json().id);
            };
            handoff = { state: 'unknown', task_id: CODES_TASK, url: PAGE };
            const open = await start('Fix the CI in https://github.com/octocat/Hello-World');
            handoff = null;
            const ended = await start('Fix the typo in https://github.com/octocat/Hello-World');
            assert.deepStrictEqual([open.result.unfinished, ended.result.unfinished], [true, undefined]);
            const page = (await t.get(`/tasks/${open.id}/compare/${ended.id}`, { as: person })).text;
            const a = /<section class="cmp-run cmp-a" aria-labelledby="cmp-a-h">[\s\S]*?<\/section>/.exec(page)[0];
            const b = /<section class="cmp-run cmp-b" aria-labelledby="cmp-b-h">[\s\S]*?<\/section>/.exec(page)[0];
            assert.match(a, /<b>Not finished\.<\/b> It is not known right now whether your machine finished it\./);
            assert.ok(a.includes(`<a class="sc-btn" href="${PAGE}" target="_blank" rel="noopener">Follow it on OpenVibe.Codes</a>`), 'the follow link');
            assert.ok(!b.includes('cmp-unfinished'), 'the run that ended has no note');
            const states = [...page.matchAll(/<tr><th>State<\/th><td>([^<]*)<\/td><\/tr>/g)].map((m) => m[1]);
            assert.deepStrictEqual(states, ['Not finished', 'Done'], 'never "succeeded" or "Done" for it');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
