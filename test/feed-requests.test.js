'use strict';
/**
 * Feed requests (plan new 124): the work fabric holds a request from a Feed Source as an observe record with
 * review.source 'feed' and the post's link; /me/feed-requests lists those for their owner only, with the post link and
 * the request's words, and one approve turns a request into a coding task on the codes agent, once. A removed request
 * is not listed. The page exists only while the work fabric is on.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const { initial } = require('../server/fabric/engine');

const SAME = { 'sec-fetch-site': 'same-origin' };
const POST = 'https://openvibe.community/p/post_01';
const WORDS = 'Please add a dark mode toggle to https://github.com/ada/site';

(async () => {
    const codesCalls = [];
    const t = await boot({
        env: { ACTOR_WORK_FABRIC: '1', ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_UNIFIED_CODE_RUNS: '0' },
        adapters: {
            checkers: { openai: async () => ({ text: '{"ok":true,"reason":"reports the change"}', cost_usd: 0 }) },
            run: {
                codes: async ({ task, requester, taskId }) => {
                    codesCalls.push({ task, requester, taskId });
                    return { text: '**Done on your machine**.\n\nAdded the toggle.', sources: [], model: 'deepseek' };
                },
            },
        },
    });
    try {
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const owner = `user:${ada.subject}`;
        const agent = (await personal.create(t.ctx.s, t.config, owner, { name: 'Builder', instructions: 'Build what is asked.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 5, schedule: 'off', status: 'active' })).row;

        // What the fabric keeps after it held two Feed requests and removed a third (fabric/engine.js holdForReview).
        const state = initial();
        const trigger = (id, text, pointer) => ({ id, source: 'feed', actor: { source: 'feed', id: 'usr_01AUTHOR', kind: 'person' }, source_scope: 'feed:community', threads: [`thread_${id}`], occurred_at: '2026-12-22T10:00:00.000Z', text, addresses_agent: 'none', read_pointer: pointer });
        state.triggers.trigger_a = trigger('trigger_a', WORDS, POST);
        state.triggers.trigger_b = trigger('trigger_b', 'Fix the typo on the home page', 'https://openvibe.community/p/post_02');
        await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [agent.id, owner, JSON.stringify(state)]);
        const held = (seq, ids, links, extra = {}) => ({ id: `obs_${seq}`, seq, at: `2026-12-22T10:0${seq}:00.000Z`, thread: `thread_${ids[0] || 'gone'}`, mode: 'observe', trigger_ids: ids, rule_ids: [],
            gate: { admitted: true, strength: 'inferred', basis: null, decision: 'review' }, decision: 'ignore', would_accept: false,
            reason: 'A request from the Feed waits for your review.', review: { source: 'feed', links, ...extra } });
        const records = [
            held(1, ['trigger_a'], [POST]),
            held(2, ['trigger_b'], ['https://openvibe.community/p/post_02']),
            held(3, [], [], { removed: 'expired', removed_at: '2026-12-22T11:00:00.000Z' }),
            held(4, ['trigger_gone'], ['https://openvibe.community/p/post_04']),
        ];
        for (const r of records) {
            await t.ctx.s.db.query(`INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, thread, rule_ids, record, created_at)
                VALUES ($1, $2, $3, $4, $5, '{}', $6::jsonb, $7)`, [r.id, agent.id, owner, r.seq, r.thread, JSON.stringify(r), r.at]);
        }

        await check('the page is not there while the work fabric is off', async () => {
            t.ctx.fabric.enabled = false;
            try {
                assert.strictEqual((await t.get('/me/feed-requests', { as: ada })).status, 404);
                assert.strictEqual((await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { decision: 'approve' }, headers: SAME })).status, 404);
            } finally { t.ctx.fabric.enabled = true; }
            assert.strictEqual(codesCalls.length, 0);
        });

        await check('its owner sees each held request with its words, its post link and one approve', async () => {
            const res = await t.get('/me/feed-requests', { as: ada });
            assert.strictEqual(res.status, 200);
            assert.ok(res.text.includes('Please add a dark mode toggle'), 'the request\'s words');
            assert.ok(res.text.includes(`href="${POST}"`), 'the post link');
            assert.ok(res.text.includes('Fix the typo on the home page'));
            assert.ok(res.text.includes('action="/me/feed-requests/obs_1/approve"'));
            assert.ok(res.text.includes('action="/me/feed-requests/obs_2/approve"'));
            assert.ok(!res.text.includes('obs_3') && !res.text.includes('obs_4') && !res.text.includes('post_04'), 'a removed request is not listed');
            assert.ok(res.text.indexOf('obs_2') < res.text.indexOf('obs_1'), 'newest first');
            assert.ok((await t.get('/me/approvals', { as: ada })).text.includes('href="/me/feed-requests"'), 'Approvals links it');
        });

        await check('nobody else sees or approves them, and a change must come from the site itself', async () => {
            const theirs = await t.get('/me/feed-requests', { as: bo });
            assert.strictEqual(theirs.status, 200);
            assert.ok(!theirs.text.includes('dark mode') && theirs.text.includes('No Feed requests'));
            assert.strictEqual((await t.get('/me/feed-requests/obs_1/approve', { as: bo, form: { decision: 'approve' }, headers: SAME })).status, 404);
            const cross = await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { decision: 'approve' }, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
            assert.strictEqual(cross.status, 403);
            assert.strictEqual((await t.get('/me/feed-requests/obs_4/approve', { as: ada, form: { decision: 'approve' }, headers: SAME })).status, 404, 'a removed request cannot be approved');
            assert.strictEqual(codesCalls.length, 0);
        });

        await check('approving starts it once as the owner\'s own coding task, with the post it came from', async () => {
            const res = await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const taskId = /\/tasks\/(tsk_[0-9A-Z]{26})/.exec(res.headers.get('location'))[1];
            const row = await t.waitFor(taskId);
            assert.strictEqual(row.state, 'succeeded', JSON.stringify(row.error_detail));
            assert.strictEqual(row.requester, owner);
            assert.strictEqual(codesCalls.length, 1);
            assert.strictEqual(codesCalls[0].taskId, taskId);
            assert.ok(codesCalls[0].task.startsWith(WORDS) && codesCalls[0].task.includes('openvibe.community/p/post_01'), codesCalls[0].task);
            assert.ok(!codesCalls[0].task.includes(POST), 'the post is never taken for the repository');
            assert.strictEqual((await t.ctx.s.db.many("SELECT id FROM actor_approvals WHERE owner = $1", [owner])).length, 0, 'it does not ask a second time');
            const again = await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(again.status, 409);
            assert.strictEqual(codesCalls.length, 1, 'a second approve starts nothing');
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.ok(page.text.includes(`href="/tasks/${taskId}"`) && !page.text.includes('action="/me/feed-requests/obs_1/approve"'));
            assert.ok(page.text.includes('action="/me/feed-requests/obs_2/approve"'), 'the other request still waits');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
