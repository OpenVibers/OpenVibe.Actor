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
const { repoIn } = require('../server/agents/codes');
const approvals = require('../server/agents/approvals');
const feedReview = require('../server/fabric/feed-review');
const fs = require('fs');
const path = require('path');

const SAME = { 'sec-fetch-site': 'same-origin' };
// The requests are held within the last hour: a held request lapses 14 days after it was held (fabric/engine.js).
const BASE = Date.now() - 3600_000;
const at = (ms) => new Date(BASE + ms).toISOString();
const POST = 'https://openvibe.community/p/post_01';
const WORDS = 'Please add a dark mode toggle to https://github.com/ada/site';
// Codes' own task ids, as the adapter's hand-off carries them.
const HANDOFF = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
const STUBBORN = 'tsk_01M4XENCR31NXDJQYDCCW2J9RA';
const ENDED = 'tsk_01M4XENCR31NXDJQYDCCW2J9RB';
const codesPage = (id) => `https://codes.example.test/run/tasks/${id}`;
// The Feed card the fabric takes in (feed.item@1), as the Feed Source reads it from Network's one feed.
const POSTER = 'usr_01JZ0000000000000000000AAA';

(async () => {
    const codesCalls = [];
    const codesCancels = [];
    const codesStops = [];
    const finish = new Map();
    // A slow run is in the adapter once its finish is set: the task is 'running' a few steps before that (routing, the
    // loop), so a test that lets it finish waits for this first.
    const armed = new Map();
    const inAdapter = (repo) => (finish.has(repo) ? Promise.resolve() : new Promise((ok) => armed.set(repo, ok)));
    // The one agent loop: a model there would read the stranger's words and write codes_task's instruction itself.
    const loopCalls = [];
    const t = await boot({
        // Unified code runs as production has them (config.js: on unless self-hosted).
        env: { ACTOR_WORK_FABRIC: '1', ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_CODES_PUBLIC_URL: 'https://codes.example.test' },
        loop: {
            async run(args) {
                loopCalls.push(args.task);
                return { text: 'Codes started it. [E1]', evidence: [], sources: [], family: 'deepseek', brain: { steps: [{ tool: 'codes_task', ok: true }] } };
            },
            async close() {},
        },
        adapters: {
            // A Stop passed on to a Codes task the run left (codes.js stop): { state } as Codes answers it, 'cancelled' only
            // when it stopped (a false in codesStops: Codes still says running).
            stop: { codes: async (args) => { codesCancels.push(args); return { state: codesStops.shift() === false ? 'running' : 'cancelled' }; } },
            checkers: { openai: async () => ({ text: '{"ok":true,"reason":"reports the change"}', cost_usd: 0 }) },
            run: {
                codes: async ({ task, requester, taskId, signal }) => {
                    codesCalls.push({ task, requester, taskId });
                    // A repository named slow… keeps working until it is stopped (Take over) or let finish.
                    if (repoIn(task).startsWith('https://github.com/ada/slow')) {
                        await new Promise((ok, no) => {
                            finish.set(repoIn(task), ok);
                            if (armed.has(repoIn(task))) armed.get(repoIn(task))();
                            const stop = () => no(Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' }));
                            if (signal.aborted) return stop();
                            signal.addEventListener('abort', stop, { once: true });
                        });
                    }
                    // Actor's own time ran out while the machine still works: the answer is a follow link, not a result.
                    if (repoIn(task).startsWith('https://github.com/ada/handoff')) {
                        return { text: 'Your machine is working on it. Follow it live.', sources: [], model: 'openvibe-codes', handoff: { state: 'running', task_id: HANDOFF, url: codesPage(HANDOFF) } };
                    }
                    // Codes does not confirm the stop: the adapter ends the run cancelled with the hand-off in the state the stop
                    // left it (codes.js: 'unknown' when Codes did not answer it cancelled).
                    if (repoIn(task).startsWith('https://github.com/ada/stubborn')) {
                        await new Promise((ok) => { finish.set('stubborn', ok); if (signal.aborted) return ok(); signal.addEventListener('abort', ok, { once: true }); });
                        throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled', handoff: { state: 'unknown', task_id: STUBBORN, url: codesPage(STUBBORN) } });
                    }
                    // The Codes task had already ended before the stop reached it: nothing was stopped.
                    if (repoIn(task).startsWith('https://github.com/ada/ended')) {
                        await new Promise((ok) => { if (signal.aborted) return ok(); signal.addEventListener('abort', ok, { once: true }); });
                        throw Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled', handoff: { state: 'succeeded', task_id: ENDED, url: codesPage(ENDED) } });
                    }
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
        state.triggers.trigger_c = trigger('trigger_c', 'Tidy both READMEs', 'https://openvibe.community/p/post_05');
        state.triggers.trigger_d = trigger('trigger_d', 'Bump the version', 'https://openvibe.community/p/post_06');
        state.triggers.trigger_e = trigger('trigger_e', 'Rebuild the docs site', 'https://openvibe.community/p/post_07');
        state.triggers.trigger_f = trigger('trigger_f', 'Fix the slow start by deleting the old cache file', 'https://openvibe.community/p/post_08');
        state.triggers.trigger_g = trigger('trigger_g', 'Rewrite the build script', 'https://openvibe.community/p/post_09');
        state.triggers.trigger_h = trigger('trigger_h', 'Rename the main branch', 'https://openvibe.community/p/post_10');
        state.triggers.trigger_i = trigger('trigger_i', 'Fix the stuck build by deleting the old lock file', 'https://openvibe.community/p/post_11');
        state.triggers.trigger_j = trigger('trigger_j', 'Speed up the tests by deleting the old fixtures folder', 'https://openvibe.community/p/post_12');
        // A payment and a deletion in words the floor's list does not hold (agents/levels.js classify finds nothing).
        state.triggers.trigger_k = trigger('trigger_k', 'Settle the balance with the vendor, then clear out the old customer records', 'https://openvibe.community/p/post_13');
        state.triggers.trigger_l = trigger('trigger_l', 'Add a search box to the docs', 'https://openvibe.community/p/post_14');
        await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [agent.id, owner, JSON.stringify(state)]);
        const held = (seq, ids, links, extra = {}) => ({ id: `obs_${seq}`, seq, at: at(seq * 60_000), thread: `thread_${ids[0] || 'gone'}`, mode: 'observe', trigger_ids: ids, rule_ids: [],
            gate: { admitted: true, strength: 'inferred', basis: null, decision: 'review' }, decision: 'ignore', would_accept: false,
            reason: 'A request from the Feed waits for your review.', review: { source: 'feed', links, ...extra } });
        const records = [
            held(1, ['trigger_a'], [POST]),
            held(2, ['trigger_b'], ['https://openvibe.community/p/post_02']),
            held(3, [], [], { removed: 'expired', removed_at: '2026-12-22T11:00:00.000Z' }),
            held(4, ['trigger_gone'], ['https://openvibe.community/p/post_04']),
            held(5, ['trigger_c'], ['https://openvibe.community/p/post_05']),
            held(6, ['trigger_d'], ['https://openvibe.community/p/post_06']),
            held(7, ['trigger_e'], ['https://openvibe.community/p/post_07']),
            held(8, ['trigger_f'], ['https://openvibe.community/p/post_08']),
            held(9, ['trigger_g'], ['https://openvibe.community/p/post_09']),
            { ...held(9, ['trigger_h'], ['https://openvibe.community/p/post_10']), id: 'obs_ten', seq: 10, at: at(10 * 60_000) },
            { ...held(9, ['trigger_i'], ['https://openvibe.community/p/post_11']), id: 'obs_eleven', seq: 11, at: at(11 * 60_000) },
            { ...held(9, ['trigger_j'], ['https://openvibe.community/p/post_12']), id: 'obs_twelve', seq: 12, at: at(12 * 60_000) },
            { ...held(9, ['trigger_k'], ['https://openvibe.community/p/post_13']), id: 'obs_thirteen', seq: 13, at: at(13 * 60_000) },
            { ...held(9, ['trigger_l'], ['https://openvibe.community/p/post_14']), id: 'obs_fourteen', seq: 14, at: at(14 * 60_000) },
        ];
        for (const r of records) {
            await t.ctx.s.db.query(`INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, thread, rule_ids, record, created_at)
                VALUES ($1, $2, $3, $4, $5, '{}', $6::jsonb, $7)`, [r.id, agent.id, owner, r.seq, r.thread, JSON.stringify(r), r.at]);
        }

        // A Feed task asks its owner once on the approvals page, whatever its words (a stranger's): the owner's yes there
        // starts the work, as a task of its own that the request follows. → the request's runs after the yes.
        const feedRuns = async (obs, agentId = agent.id, who = owner) => {
            const v = (await t.ctx.s.db.maybe('SELECT tasks FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $3 AND observe_id = $2', [who, obs, agentId])).tasks;
            return typeof v === 'string' ? JSON.parse(v) : v;
        };
        const yes = async (obs, agentId = agent.id, who = owner) => {
            for (const run of await feedRuns(obs, agentId, who)) {
                const row = await t.waitFor(run.task_id);
                const ask = (typeof row.result === 'string' ? JSON.parse(row.result) : row.result).approval;
                assert.ok(ask && ask.id, `the Feed task asked first: ${JSON.stringify(row.result)}`);
                const out = await approvals.decide(t.ctx, who, ask.id, 'approve');
                assert.ok(out.task, JSON.stringify(out));
            }
            return feedRuns(obs, agentId, who);
        };

        await check('the page is not there while the work fabric is off', async () => {
            t.ctx.fabric.enabled = false;
            try {
                assert.strictEqual((await t.get('/me/feed-requests', { as: ada })).status, 404);
                assert.strictEqual((await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { decision: 'approve' }, headers: SAME })).status, 404);
            } finally { t.ctx.fabric.enabled = true; }
            assert.strictEqual(codesCalls.length, 0);
        });

        await check('its owner sees each held request with its words, its post link and one approve', async () => {
            const res = await t.get('/me/feed-requests', { as: ada });
            assert.strictEqual(res.status, 200);
            assert.ok(res.text.includes('Please add a dark mode toggle'), 'the request\'s words');
            assert.ok(res.text.includes(`href="${POST}"`), 'the post link');
            assert.ok(res.text.includes('Fix the typo on the home page'));
            assert.ok(res.text.includes(`action="/me/feed-requests/${agent.id}/obs_1/approve"`));
            assert.ok(res.text.includes(`action="/me/feed-requests/${agent.id}/obs_2/approve"`));
            assert.ok(!res.text.includes('obs_3') && !res.text.includes('obs_4') && !res.text.includes('post_04'), 'a removed request is not listed');
            assert.ok(res.text.indexOf('obs_2') < res.text.indexOf('obs_1'), 'newest first');
            assert.ok((await t.get('/me/approvals', { as: ada })).text.includes('href="/me/feed-requests"'), 'Approvals links it');
        });

        await check('nobody else sees or approves them, and a change must come from the site itself', async () => {
            const theirs = await t.get('/me/feed-requests', { as: bo });
            assert.strictEqual(theirs.status, 200);
            assert.ok(!theirs.text.includes('dark mode') && theirs.text.includes('No Feed requests'));
            assert.strictEqual((await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: bo, form: { decision: 'approve' }, headers: SAME })).status, 404);
            const cross = await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { decision: 'approve' }, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
            assert.strictEqual(cross.status, 403);
            assert.strictEqual((await t.get(`/me/feed-requests/${agent.id}/obs_4/approve`, { as: ada, form: { decision: 'approve' }, headers: SAME })).status, 404, 'a removed request cannot be approved');
            assert.strictEqual(codesCalls.length, 0);
        });

        await check('the approval suggests the repositories the words name, for the owner to check', async () => {
            const res = await t.get('/me/feed-requests', { as: ada });
            assert.ok(/<textarea name="repos"[^>]*>https:\/\/github.com\/ada\/site<\/textarea>/.test(res.text), 'the repository in the words is filled in');
            assert.ok(res.text.includes('Filled in from the request'));
        });

        await check('the owner names one to three repositories as https addresses, or nothing starts', async () => {
            for (const repos of ['', 'my site', 'http://github.com/ada/site', 'https://a.dev/x/1 https://a.dev/x/2 https://a.dev/x/3 https://a.dev/x/4']) {
                const res = await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { repos }, headers: SAME });
                assert.strictEqual(res.status, 422, repos);
                assert.ok(res.text.includes('role="alert"'));
            }
            assert.strictEqual(codesCalls.length, 0);
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*) FROM actor_feed_approvals')), 0, 'no claim is left behind');
        });

        let taskIds;
        await check('approving starts one task for each repository the owner named, once, and only there', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { repos: 'https://github.com/ada/site\nhttps://github.com/ada/docs.git' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            assert.strictEqual(res.headers.get('location'), `/me/feed-requests#feed-${agent.id}-obs_1`);
            await yes('obs_1');
            const saved = await t.ctx.s.db.maybe('SELECT task_id, tasks FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $3 AND observe_id = $2', [owner, 'obs_1', agent.id]);
            const tasks = typeof saved.tasks === 'string' ? JSON.parse(saved.tasks) : saved.tasks;
            assert.deepStrictEqual(tasks.map((x) => x.repo), ['https://github.com/ada/site', 'https://github.com/ada/docs']);
            taskIds = tasks.map((x) => x.task_id);
            assert.strictEqual(saved.task_id, taskIds[0]);
            for (const id of taskIds) {
                const row = await t.waitFor(id);
                assert.strictEqual(row.state, 'succeeded', JSON.stringify(row.error_detail));
                assert.strictEqual(row.requester, owner);
            }
            assert.strictEqual(loopCalls.length, 0, `no model reads the stranger's words to choose the repository: ${JSON.stringify(loopCalls).slice(0, 300)}`);
            assert.strictEqual(codesCalls.length, 2);
            for (const id of taskIds) assert.strictEqual((await t.ctx.s.db.maybe('SELECT via FROM tasks WHERE id = $1', [id])).via, 'feed', 'the words are not the owner\'s own');
            assert.deepStrictEqual(codesCalls.map((c) => repoIn(c.task)).sort(), ['https://github.com/ada/docs', 'https://github.com/ada/site'], 'Codes works where the owner said');
            for (const c of codesCalls) {
                assert.ok(c.task.includes('Please add a dark mode toggle') && c.task.includes('openvibe.community/p/post_01'), c.task);
                assert.ok(!c.task.includes(POST), 'the post is never taken for the repository');
            }
            assert.deepStrictEqual((await t.ctx.s.db.many('SELECT state FROM actor_approvals WHERE owner = $1', [owner])).map((r) => r.state), ['approved', 'approved'], 'one ask for each repository, and none after the yes');
            const again = await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { repos: 'https://github.com/ada/site' }, headers: SAME });
            assert.strictEqual(again.status, 409);
            assert.strictEqual(codesCalls.length, 2, 'a second approve starts nothing');
        });

        await check('the page shows each repository\'s progress, with its task', async () => {
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.ok(!page.text.includes(`action="/me/feed-requests/${agent.id}/obs_1/approve"`));
            assert.ok(page.text.includes('github.com/ada/site') && page.text.includes('github.com/ada/docs'));
            for (const id of taskIds) assert.ok(page.text.includes(`href="/tasks/${id}"`));
            for (const id of taskIds) assert.strictEqual((await t.get(`/tasks/${id}`, { as: ada })).status, 200, 'the owner opens each task');
            assert.strictEqual((page.text.match(/data-state="succeeded">Done</g) || []).length, 2);
            assert.ok(!page.text.includes('/take-over/'), 'a finished task has nothing to take over');
            assert.ok(page.text.includes(`action="/me/feed-requests/${agent.id}/obs_2/approve"`), 'the other request still waits');
        });

        await check('the owner takes a running task over: it stops, and the page says where to carry on', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_2/approve`, { as: ada, form: { repos: 'https://github.com/ada/slow' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes('obs_2');
            const id = (await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $3 AND observe_id = $2', [owner, 'obs_2', agent.id])).task_id;
            await t.waitFor(id, ['running']);
            const live = await t.get('/me/feed-requests', { as: ada });
            assert.ok(live.text.includes('data-state="running">Working<'));
            assert.ok(live.text.includes(`action="/me/feed-requests/${agent.id}/obs_2/take-over/${id}"`));
            assert.strictEqual((await t.get(`/me/feed-requests/${agent.id}/obs_2/take-over/${id}`, { as: bo, form: { go: '1' }, headers: SAME })).status, 404, 'nobody else takes it over');
            assert.strictEqual((await t.get(`/me/feed-requests/${agent.id}/obs_2/take-over/${taskIds[0]}`, { as: ada, form: { go: '1' }, headers: SAME })).status, 404, 'only this request\'s own tasks');
            const took = await t.get(`/me/feed-requests/${agent.id}/obs_2/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(took.status, 303);
            assert.strictEqual((await t.waitFor(id)).state, 'cancelled');
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.ok(page.text.includes('You took it over'));
            // Where the link goes is the configured OpenVibe.Codes (config.services.codesPublicUrl), never "undefined/run".
            assert.ok(page.text.includes('href="https://codes.example.test/run" rel="noopener">Carry on in OpenVibe.Codes'), 'the link leads to Codes');
            assert.ok(!page.text.includes('undefined'));
            assert.ok(!page.text.includes('/take-over/'));
        });

        const runsOf = async (obs, agentId = agent.id) => {
            const v = (await t.ctx.s.db.maybe('SELECT tasks FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $3 AND observe_id = $2', [owner, obs, agentId])).tasks;
            return typeof v === 'string' ? JSON.parse(v) : v;
        };
        // engine.cancel held until both clicks reached it: each read the request before the other wrote it.
        await check('two take-overs of one request at once both stay taken over', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_5/approve`, { as: ada, form: { repos: 'https://github.com/ada/slow-one https://github.com/ada/slow-two' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes('obs_5');
            const ids = (await runsOf('obs_5')).map((x) => x.task_id);
            for (const id of ids) await t.waitFor(id, ['running']);
            const real = t.ctx.engine.cancel;
            let reached = 0, release;
            const both = new Promise((ok) => { release = ok; });
            t.ctx.engine.cancel = async (id, by) => { reached += 1; if (reached === ids.length) release(); await both; return real(id, by); };
            let took;
            try {
                took = await Promise.all(ids.map((id) => t.get(`/me/feed-requests/${agent.id}/obs_5/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME })));
            } finally { t.ctx.engine.cancel = real; }
            assert.deepStrictEqual(took.map((x) => x.status), [303, 303]);
            for (const id of ids) assert.strictEqual((await t.waitFor(id)).state, 'cancelled');
            const runs = await runsOf('obs_5');
            assert.deepStrictEqual(runs.map((x) => x.repo), ['https://github.com/ada/slow-one', 'https://github.com/ada/slow-two'], 'the order is kept');
            assert.deepStrictEqual(runs.map((x) => typeof x.taken_over_at), ['string', 'string'], JSON.stringify(runs));
            assert.strictEqual(((await t.get('/me/feed-requests', { as: ada })).text.match(/You took it over/g) || []).length, 3);
        });

        // The task ends between the page's reading and the click: it was not taken over, its result stands.
        await check('a take-over that lands as the task finishes leaves it done', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_6/approve`, { as: ada, form: { repos: 'https://github.com/ada/slow-last' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes('obs_6');
            const [{ task_id: id }] = await runsOf('obs_6');
            await t.waitFor(id, ['running']);
            await inAdapter('https://github.com/ada/slow-last');
            const real = t.ctx.engine.cancel;
            t.ctx.engine.cancel = async (tid, by) => { finish.get('https://github.com/ada/slow-last')(); await t.waitFor(tid); return real(tid, by); };
            let took;
            try {
                took = await t.get(`/me/feed-requests/${agent.id}/obs_6/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            } finally { t.ctx.engine.cancel = real; }
            assert.strictEqual(took.status, 409);
            assert.strictEqual((await t.waitFor(id)).state, 'succeeded');
            assert.ok(!(await runsOf('obs_6'))[0].taken_over_at, 'not recorded as taken over');
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.strictEqual((page.text.match(/You took it over/g) || []).length, 3, 'no new take-over is shown');
        });
        const page = async () => (await t.get('/me/feed-requests', { as: ada })).text;
        // One request's panel: from its id to the next panel (or the page's end).
        const rowOf = (text, obs) => { const at = text.indexOf(`id="feed-${agent.id}-${obs}"`); const next = text.indexOf('<li class="pa-panel"', at); return text.slice(at, next > at ? next : undefined); };
        const taskOf = async (obs, agentId) => (await runsOf(obs, agentId))[0].task_id;
        const resultOf = (row) => (typeof row.result === 'string' ? JSON.parse(row.result) : row.result);

        // Actor's run ended with Codes still working: Actor records it as succeeded, but it is not done.
        await check('a task Codes still works on is shown as working, with Take over, not as done', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_7/approve`, { as: ada, form: { repos: 'https://github.com/ada/handoff' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes('obs_7');
            const id = await taskOf('obs_7');
            const row = await t.waitFor(id);
            assert.strictEqual(row.state, 'succeeded', 'Actor\'s own run is over');
            assert.strictEqual(resultOf(row).unfinished, true);
            const html = rowOf(await page(), 'obs_7');
            assert.ok(html.includes('data-state="running">Working<'), html);
            assert.ok(!html.includes('>Done<'), 'not done');
            assert.ok(html.includes(`action="/me/feed-requests/${agent.id}/obs_7/take-over/${id}"`), 'Take over stays');
        });

        await check('taking over work Codes still holds needs Codes to say it stopped', async () => {
            const id = await taskOf('obs_7');
            codesStops.push(false);
            const refused = await t.get(`/me/feed-requests/${agent.id}/obs_7/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(refused.status, 409);
            assert.ok(refused.text.includes('role="alert">OpenVibe.Codes did not confirm') && !rowOf(refused.text, 'obs_7').includes('You took it over'));
            assert.deepStrictEqual(codesCancels.at(-1), { requester: owner, taskId: HANDOFF }, 'Codes is asked to stop its own task, as the owner');
            assert.ok(!(await runsOf('obs_7'))[0].taken_over_at, 'not recorded as taken over');
            assert.ok((await page()).includes(`action="/me/feed-requests/${agent.id}/obs_7/take-over/${id}"`), 'it can be tried again');
            const took = await t.get(`/me/feed-requests/${agent.id}/obs_7/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(took.status, 303);
            assert.strictEqual(typeof (await runsOf('obs_7'))[0].taken_over_at, 'string');
            assert.ok(rowOf(await page(), 'obs_7').includes('You took it over'));
        });

        // The cancel went to Codes and Codes did not confirm it stopped: the machine can keep editing after the owner resumes.
        await check('a stop Codes did not confirm is not "You took it over", and it can be tried again', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_9/approve`, { as: ada, form: { repos: 'https://github.com/ada/stubborn' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes('obs_9');
            const id = await taskOf('obs_9');
            await t.waitFor(id, ['running']);
            const refused = await t.get(`/me/feed-requests/${agent.id}/obs_9/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(refused.status, 409, JSON.stringify(await t.ctx.s.db.maybe('SELECT state, error_code, result FROM tasks WHERE id = $1', [id])));
            assert.ok(refused.text.includes('role="alert">OpenVibe.Codes did not confirm that it stopped the job on your machine') && !rowOf(refused.text, 'obs_9').includes('You took it over'));
            const row = await t.waitFor(id);
            assert.strictEqual(row.state, 'cancelled', 'Actor\'s run is over');
            assert.strictEqual(resultOf(row).handoff.task_id, STUBBORN, 'the task keeps where the machine still works');
            assert.strictEqual(resultOf(row).handoff.state, 'unknown', 'not said as stopped');
            assert.ok(!(await runsOf('obs_9'))[0].taken_over_at);
            const html = rowOf(await page(), 'obs_9');
            assert.ok(html.includes('data-state="unknown">') && !html.includes('You took it over') && !html.includes('>Done<'), html);
            assert.ok(html.includes(`action="/me/feed-requests/${agent.id}/obs_9/take-over/${id}"`), 'Take over stays until Codes stops it');
            // Tried again: the task's own repeat Stop (engine.js repeatStop) asks Codes, as the owner, and keeps its answer.
            codesStops.push(true);
            const again = await t.get(`/me/feed-requests/${agent.id}/obs_9/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(again.status, 303);
            assert.deepStrictEqual(codesCancels.at(-1), { requester: owner, taskId: STUBBORN });
            assert.strictEqual(resultOf(await t.waitFor(id)).handoff.state, 'cancelled', 'the task now says it stopped too');
            assert.ok(rowOf(await page(), 'obs_9').includes('You took it over'));
        });

        // The stop reached a Codes task that had already finished: nothing was stopped, so nothing was taken over.
        await check('a take-over that finds the Codes task already ended is not "You took it over"', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_ten/approve`, { as: ada, form: { repos: 'https://github.com/ada/ended' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes('obs_ten');
            const id = await taskOf('obs_ten');
            await t.waitFor(id, ['running']);
            const took = await t.get(`/me/feed-requests/${agent.id}/obs_ten/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(took.status, 409);
            assert.ok(took.text.includes('role="alert">It had already ended on your machine (succeeded)'), took.text.slice(0, 400));
            assert.ok(!(await runsOf('obs_ten'))[0].taken_over_at, 'not recorded as taken over');
            assert.ok(!rowOf(await page(), 'obs_ten').includes('You took it over'));
        });

        // A pending mandatory approval ends Actor's task as succeeded too, before anything has started.
        let asked;
        await check('a task that waits for its owner\'s approval is not done, and approving keeps it in the request', async () => {
            const before = codesCalls.length;
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_8/approve`, { as: ada, form: { repos: 'https://github.com/ada/floor' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const first = await taskOf('obs_8');
            const row = await t.waitFor(first);
            asked = resultOf(row).approval;
            assert.ok(asked && asked.id, JSON.stringify(row.result));
            assert.strictEqual(codesCalls.length, before, 'nothing reached Codes');
            const html = rowOf(await page(), 'obs_8');
            assert.ok(html.includes('data-state="approval">Needs your approval<') && !html.includes('>Done<'), html);
            assert.ok(html.includes(`href="/me/approvals/${asked.id}"`), 'it leads to the approval');
            assert.ok(!html.includes('/take-over/'), 'nothing runs yet');
            // Approving it starts the work as another task. It stays a Feed task (no model picks the repository from
            // the stranger's words) and takes the old one's place, so the owner keeps seeing its progress.
            const approved = await t.get(`/me/approvals/${asked.id}`, { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(approved.status, 303);
            const next = /\/tasks\/(tsk_[0-9A-Z]{26})/.exec(approved.headers.get('location'))[1];
            assert.notStrictEqual(next, first);
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT via FROM tasks WHERE id = $1', [next])).via, 'feed');
            const [run] = await runsOf('obs_8');
            assert.strictEqual(run.task_id, next, 'the request follows the new task');
            assert.strictEqual(run.repo, 'https://github.com/ada/floor');
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $3 AND observe_id = $2', [owner, 'obs_8', agent.id])).task_id, next);
            assert.ok((await page()).includes(`href="/tasks/${next}"`));
            assert.strictEqual(loopCalls.length, 0, 'no model read the stranger\'s words');
            // The yes covers these words (a deletion, on the floor), so the task it started runs on the machine, once, and
            // is over before the next check counts the machine's starts.
            const ran = await t.waitFor(next);
            assert.strictEqual(ran.state, 'succeeded', ran.error_detail);
            assert.strictEqual(codesCalls.length, before + 1, 'the yes started it on the machine, once');
            assert.strictEqual(repoIn(codesCalls.at(-1).task), 'https://github.com/ada/floor');
        });

        // The floor's word list does not cover a stranger's words: "settle the balance" pays and "clear out" deletes, and
        // neither is on it. The Feed approve only names the repositories, so nothing reaches the machine until the owner
        // says yes on the approvals page, and that yes is not asked again.
        await check('a Feed request that pays or deletes in other words asks first, and the owner\'s yes there starts it once', async () => {
            const before = codesCalls.length;
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_thirteen/approve`, { as: ada, form: { repos: 'https://github.com/ada/shop' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const first = await taskOf('obs_thirteen');
            assert.strictEqual((await t.ctx.s.db.one('SELECT level FROM tasks WHERE id = $1', [first])).level, 'full', 'at full access');
            const ask = resultOf(await t.waitFor(first)).approval;
            assert.ok(ask && ask.id, 'it asked first');
            assert.strictEqual(codesCalls.length, before, 'nothing reached the machine on the Feed page\'s approve');
            const card = await t.ctx.s.db.one('SELECT kind, summary, state FROM actor_approvals WHERE id = $1', [ask.id]);
            assert.deepStrictEqual([card.kind, card.state], ['codes.task', 'pending']);
            assert.match(card.summary, /from a Feed post someone else wrote/);
            assert.ok(rowOf(await page(), 'obs_thirteen').includes(`href="/me/approvals/${ask.id}"`), 'the request leads to the approval');
            const out = await approvals.decide(t.ctx, owner, ask.id, 'approve');
            assert.ok(out.task, JSON.stringify(out));
            assert.strictEqual((await t.waitFor(out.task.id)).state, 'succeeded');
            assert.strictEqual(codesCalls.length, before + 1, 'the yes started it on the machine, once');
            assert.ok(codesCalls.at(-1).task.includes('Settle the balance with the vendor'), codesCalls.at(-1).task);
            assert.strictEqual(Number(await t.ctx.s.db.value("SELECT count(*) FROM actor_approvals WHERE owner = $1 AND state = 'pending' AND task_id = $2", [owner, out.task.id])), 0, 'the yes is not asked again');
            assert.strictEqual((await runsOf('obs_thirteen'))[0].task_id, out.task.id, 'the request follows the task the yes started');
        });

        // Main's one-yes-one-task rule (approval:<id> as the idempotency key) holds for a Feed task's approval too: two
        // yeses at once (a double click, the page and the Action Center) start one coding task, it stays a Feed task,
        // and the request follows that one task.
        // approved-floor-task: the words delete ("deleting the old lock file"), so the floor asks too; the yes on that card
        // is the one decision for this work. Before, the task it started asked again with the same words, and each yes made
        // one more task with one more card: Codes never started.
        await check('approved-floor-task: two yeses at once on a Feed task\'s approval start one task, it runs once, and nothing asks again', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_eleven/approve`, { as: ada, form: { repos: 'https://github.com/ada/lock' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const first = await taskOf('obs_eleven');
            const ask = resultOf(await t.waitFor(first)).approval;
            assert.ok(ask && ask.id, 'it asked first');
            const before = codesCalls.length;
            const outs = await Promise.all([1, 2].map(() => approvals.decide(t.ctx, owner, ask.id, 'approve')));
            const ids = outs.map((o) => o.task && o.task.id);
            assert.ok(ids[0] && ids[0] === ids[1], `both yeses answer the same task: ${JSON.stringify(outs.map((o) => o.error || o.task.id))}`);
            const started = await t.ctx.s.db.many("SELECT id, via FROM tasks WHERE requester = $1 AND agent = 'codes' AND id <> $2 AND created_at >= (SELECT created_at FROM tasks WHERE id = $2)", [owner, first]);
            assert.deepStrictEqual(started.map((r) => [r.id, r.via]), [[ids[0], 'feed']], 'one coding task, still a Feed task');
            const done = await t.waitFor(ids[0]);
            assert.strictEqual(done.state, 'succeeded', done.error_detail);
            assert.strictEqual(resultOf(done).approval, undefined, 'the approved task does not ask again');
            assert.strictEqual(codesCalls.length - before, 1, 'one start on the machine');
            assert.ok(codesCalls.at(-1).task.includes('deleting the old lock file') && repoIn(codesCalls.at(-1).task) === 'https://github.com/ada/lock', codesCalls.at(-1).task);
            const cards = await t.ctx.s.db.many('SELECT id, state FROM actor_approvals WHERE owner = $1 AND task_id IN ($2, $3) ORDER BY created_at, id', [owner, first, ids[0]]);
            assert.deepStrictEqual(cards.map((c) => [c.id, c.state]), [[ask.id, 'approved']], 'one card for this work, answered: no duplicate pending');
            const runs = await runsOf('obs_eleven');
            assert.deepStrictEqual(runs.map((r) => r.task_id), [ids[0]], 'the request follows the one task');
        });

        // A task the owner's yes started whose yes cannot be read: asking again would put the same card in front of the
        // owner once more, so it ends, plainly, with nothing run and nothing asked.
        // unread-approval-recovery: the card it came from is decided and stays so, so the refusal sends the owner to a new
        // task. Before, it said "Start it again from your approvals page", where the card had no button and another
        // decision answered 409.
        await check('unread-approval-recovery: a Feed task whose yes cannot be read ends with a refusal that points to a new task, and the decided card stays final', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_fourteen/approve`, { as: ada, form: { repos: 'https://github.com/ada/docs-search' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const first = await taskOf('obs_fourteen');
            const ask = resultOf(await t.waitFor(first)).approval;
            assert.ok(ask && ask.id, 'it asked first');
            const pending = await t.get(`/me/approvals/${ask.id}`, { as: ada });
            assert.ok(pending.text.includes('value="approve"') && pending.text.includes('Approve and start it'), 'a pending card can be approved');
            const before = codesCalls.length;
            const db = t.ctx.s.db;
            const maybe = db.maybe;
            db.maybe = async function (sql, ...rest) {
                if (String(sql).includes("FROM actor_approvals WHERE result_task_id = $1 AND owner = $2 AND kind = 'codes.task' AND state = 'approved'")) throw new Error('db down');
                return maybe.call(this, sql, ...rest);
            };
            let row;
            let out;
            try {
                out = await approvals.decide(t.ctx, owner, ask.id, 'approve');
                assert.ok(out.task, JSON.stringify(out));
                row = await t.waitFor(out.task.id);
            } finally {
                db.maybe = maybe;
            }
            assert.deepStrictEqual([row.state, row.error_code], ['failed', 'actor.codes.not_run'], JSON.stringify(row.result));
            assert.strictEqual(row.error_detail, 'Your approval for this coding task could not be read just now, so nothing ran on your machine and nothing was asked again. That approval stays as you decided it and cannot be used again: to run this work, submit it as a new task.');
            assert.doesNotMatch(row.error_detail, /approvals page/, 'it does not send the owner to a card already spent');
            assert.strictEqual(codesCalls.length, before, 'nothing reached the machine');
            const cards = await t.ctx.s.db.many('SELECT id, state FROM actor_approvals WHERE owner = $1 AND task_id IN ($2, $3)', [owner, first, out.task.id]);
            assert.deepStrictEqual(cards.map((c) => [c.id, c.state]), [[ask.id, 'approved']], 'no second card');
            // The decided card stays final: no button, it links the task the yes started, and another decision is refused.
            const decided = await t.get(`/me/approvals/${ask.id}`, { as: ada });
            assert.ok(!decided.text.includes('value="approve"') && !decided.text.includes('Approve and start it'), 'a decided card offers no approve');
            assert.ok(decided.text.includes('You approved this once.') && decided.text.includes(`href="/tasks/${out.task.id}"`), 'it says it was approved and links the task');
            const again = await approvals.decide(t.ctx, owner, ask.id, 'approve');
            assert.deepStrictEqual([again.status, again.error], [409, 'This request is already approved.']);
            assert.strictEqual(codesCalls.length, before, 'nothing reached the machine after that either');
            // The task page carries the instruction and its way on: a new task.
            const taskPage = await t.get(`/tasks/${out.task.id}`, { as: ada });
            assert.ok(taskPage.text.includes('submit it as a new task') && taskPage.text.includes('href="/#task"'), 'the task page says it and offers a new task');
        });

        // The yes is written in the task's own transaction, only over a request still pending (PR #952), and the request
        // follows the new task inside that same claim: a no that lands while the yes is making the task wins, nothing
        // starts, and the request stays on the task that asked.
        await check('a no that lands while a Feed task\'s yes is making the task wins, and the request stays where it was', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_twelve/approve`, { as: ada, form: { repos: 'https://github.com/ada/race' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const first = await taskOf('obs_twelve');
            const ask = resultOf(await t.waitFor(first)).approval;
            assert.ok(ask && ask.id, 'it asked first');
            const before = codesCalls.length;
            const tx = t.ctx.s.tx;
            let once = true;
            let no = null;
            t.ctx.s.tx = async (body) => { if (once) { once = false; no = await approvals.decide(t.ctx, owner, ask.id, 'decline'); } return tx(body); };
            const yes = await approvals.decide(t.ctx, owner, ask.id, 'approve').finally(() => { t.ctx.s.tx = tx; });
            assert.strictEqual(no && no.row && no.row.state, 'declined', JSON.stringify(no));
            assert.deepStrictEqual([yes.status, yes.task], [409, undefined], JSON.stringify(yes));
            assert.strictEqual((await t.ctx.s.db.one('SELECT state FROM actor_approvals WHERE id = $1', [ask.id])).state, 'declined');
            const started = await t.ctx.s.db.many("SELECT id FROM tasks WHERE requester = $1 AND agent = 'codes' AND id <> $2 AND created_at >= (SELECT created_at FROM tasks WHERE id = $2)", [owner, first]);
            assert.deepStrictEqual(started, [], 'no coding task after the no');
            assert.strictEqual(codesCalls.length, before, 'nothing reached Codes');
            assert.deepStrictEqual((await runsOf('obs_twelve')).map((r) => r.task_id), [first], 'the request still follows the task that asked');
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $3 AND observe_id = $2', [owner, 'obs_twelve', agent.id])).task_id, first);
        });

        // A real Feed post, as the fabric takes it in, reaches the same page: no record is written by hand.
        await check('a Feed post taken in by a Feed Source reaches the page and can be approved', async () => {
            const scout = (await personal.create(t.ctx.s, t.config, owner, { name: 'Scout', instructions: 'Watch the Feed.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 5, schedule: 'off', status: 'active' })).row;
            const fabric = t.ctx.fabric;
            const configure = { sources: { feed: { kind: 'feed', enabled: true, self: 'agent', scopes: ['feed:community'], receive_all: ['feed:community'] } },
                policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Build requested features', mode: 'auto' }],
                    sources: { feed: { allowed: [POSTER], bots: [], admission: {} } }, budget: { usd: 5, tokens: 1000, wall_minutes: 10 } } };
            await fabric.command(owner, scout.id, 'configure', configure);
            const card = { id: 'f:community:post:real', kind: 'post', url: 'https://openvibe.community/p/real', title: 'A light theme for the overlay', text: 'Please add a light theme to https://github.com/ada/overlay',
                at: new Date(Date.now() + 60_000).toISOString(), site: 'community', site_name: 'Community', actor: { name: 'Alex', avatar: null }, subject: POSTER, media: null, counts: { likes: 0, comments: 0 } };
            assert.deepStrictEqual((await fabric.onFeedItems([card])).map((x) => x.status), ['stored']);
            await fabric.command(owner, scout.id, 'tick');
            const text = await page();
            assert.ok(text.includes('Please add a light theme') && text.includes('href="https://openvibe.community/p/real"'), 'the post reaches the page');
            const obs = /id="feed-([^"-]+)-(observe_\d+)"/.exec(text.slice(text.indexOf('Please add a light theme') - 600));
            assert.ok(obs, 'its record id');
            const before = codesCalls.length;
            assert.strictEqual(obs[1], scout.id, 'named by its agent');
            const res = await t.get(`/me/feed-requests/${obs[1]}/${obs[2]}/approve`, { as: ada, form: { repos: 'https://github.com/ada/overlay' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await yes(obs[2], scout.id);
            await t.waitFor(await taskOf(obs[2], scout.id));
            assert.strictEqual(codesCalls.length, before + 1);
            assert.strictEqual(repoIn(codesCalls.at(-1).task), 'https://github.com/ada/overlay');
        });
        // ── Names, retries, windows and pages (this branch), on main's approve: it names the repositories and returns
        // to the page, so a request's task is read from its approval row. ──
        const actionFor = (text, words) => {
            const i = text.indexOf(words);
            const m = i < 0 ? null : /action="([^"]+\/approve)"/.exec(text.slice(i));
            return m ? m[1] : null;
        };
        const approvedTask = async (who, agentId, obs) => {
            const row = await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $2 AND observe_id = $3', [who, agentId, obs]);
            return row && row.task_id;
        };
        const make = async (who, name) => (await personal.create(t.ctx.s, t.config, who, { name, instructions: 'Do what is asked.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 5, schedule: 'off', status: 'active' })).row;
        // Observe record ids are numbered per agent (fabric/engine.js recordObserve: observe_1, observe_2, …), so two
        // agents, of one person or of two, hold requests with the same id. Each is seeded in its own aggregate and goes
        // to SQL through the fabric's own mirror (service.js), as a held request does.
        const hold = async (who, row, text, post) => {
            const st = initial();
            st.triggers.trigger_1 = trigger('trigger_1', text, post);
            st.observe = [held(1, ['trigger_1'], [post])]; st.observe_seq = 1;
            await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [row.id, who, JSON.stringify(st)]);
            await t.ctx.fabric.command(who, row.id, 'tick');
        };
        const boOwner = `user:${bo.subject}`;
        const boAgent = await make(boOwner, 'Logo maker');
        const fixer = await make(owner, 'Fixer');
        const writer = await make(owner, 'Writer');
        await hold(boOwner, boAgent, 'Bo would like a new logo', 'https://openvibe.community/p/post_bo');
        await hold(owner, fixer, 'Translate the README to French', 'https://openvibe.community/p/post_fr');
        await hold(owner, writer, 'Write a changelog entry for the release', 'https://openvibe.community/p/post_cl');

        await check('a request whose record id another agent also uses is listed, for its own owner only, and starts its own task', async () => {
            const mine = await t.get('/me/feed-requests', { as: ada });
            assert.ok(mine.text.includes('Translate the README to French'), 'the Fixer\'s request is listed although another agent has a record with its id');
            assert.ok(mine.text.includes('Write a changelog entry'), 'the Writer\'s request is listed although the Fixer has a record with its id');
            assert.ok(!mine.text.includes('Bo would like'), 'not another person\'s request');
            const theirs = await t.get('/me/feed-requests', { as: bo });
            assert.ok(theirs.text.includes('Bo would like a new logo') && !theirs.text.includes('French'));
            const fr = actionFor(mine.text, 'Translate the README to French');
            const cl = actionFor(mine.text, 'Write a changelog entry');
            assert.strictEqual(fr, `/me/feed-requests/${fixer.id}/obs_1/approve`);
            assert.strictEqual(cl, `/me/feed-requests/${writer.id}/obs_1/approve`);
            assert.strictEqual((await t.get(fr, { as: bo, form: { repos: 'https://github.com/bo/logo' }, headers: SAME })).status, 404, 'Bo cannot approve Ada\'s request');
            const before = codesCalls.length;
            const res = await t.get(fr, { as: ada, form: { repos: 'https://github.com/ada/readme' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            assert.strictEqual(res.headers.get('location'), `/me/feed-requests#feed-${fixer.id}-obs_1`);
            await yes('obs_1', fixer.id);
            const frTask = await approvedTask(owner, fixer.id, 'obs_1');
            assert.strictEqual((await t.waitFor(frTask)).state, 'succeeded');
            assert.strictEqual(codesCalls.length, before + 1);
            assert.ok(codesCalls.at(-1).task.includes('Translate the README to French'), codesCalls.at(-1).task);
            const after = await t.get('/me/feed-requests', { as: ada });
            assert.strictEqual(actionFor(after.text, 'Write a changelog entry'), cl, 'the Writer\'s request with the same id still waits');
            const res2 = await t.get(cl, { as: ada, form: { repos: 'https://github.com/ada/changelog' }, headers: SAME });
            assert.strictEqual(res2.status, 303, 'approving the second agent\'s request is not taken for the first one\'s');
            await yes('obs_1', writer.id);
            const clTask = await approvedTask(owner, writer.id, 'obs_1');
            assert.ok(clTask && clTask !== frTask);
            assert.strictEqual((await t.waitFor(clTask)).state, 'succeeded');
            assert.ok(codesCalls.at(-1).task.includes('Write a changelog entry'), codesCalls.at(-1).task);
            const both = await t.get('/me/feed-requests', { as: ada });
            assert.ok(both.text.includes(`href="/tasks/${frTask}"`) && both.text.includes(`href="/tasks/${clTask}"`), 'each request links its own task');
            assert.ok(actionFor((await t.get('/me/feed-requests', { as: bo })).text, 'Bo would like a new logo'), 'Bo\'s request still waits');
        });

        await check('an approve cut off after its task started is finished by a retry, with the claim\'s repository and no second task', async () => {
            const mike = t.network.addUser('mike');
            const mikeOwner = `user:${mike.subject}`;
            const mikeAgent = await make(mikeOwner, 'Helper');
            await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [mikeAgent.id, mikeOwner, JSON.stringify((() => {
                const st = initial(); st.triggers.trigger_m = trigger('trigger_m', 'Add a footer to the site', 'https://openvibe.community/p/post_m'); return st;
            })())]);
            const rec = held(7, ['trigger_m'], ['https://openvibe.community/p/post_m']);
            rec.id = 'obs_mike';
            await t.ctx.s.db.query(`INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, thread, rule_ids, record, created_at)
                VALUES ($1, $2, $3, $4, $5, '{}', $6::jsonb, $7)`, [rec.id, mikeAgent.id, mikeOwner, rec.seq, rec.thread, JSON.stringify(rec), rec.at]);
            const url = actionFor((await t.get('/me/feed-requests', { as: mike })).text, 'Add a footer');
            assert.strictEqual(url, `/me/feed-requests/${mikeAgent.id}/obs_mike/approve`);
            // The connection drops just as the started task is written down against the request (a deploy, a timeout).
            const db = t.ctx.s.db, orig = { query: db.query, maybe: db.maybe };
            let cut = 0;
            const trap = (fn) => async function (sql, ...rest) {
                if (!cut && /actor_feed_approvals/.test(sql) && /^\s*(UPDATE|INSERT)/i.test(sql) && /task_id/.test(sql)) { cut++; throw new Error('connection terminated'); }
                return fn.call(this, sql, ...rest);
            };
            db.query = trap(orig.query); db.maybe = trap(orig.maybe);
            const before = codesCalls.length;
            let first;
            try { first = await t.get(url, { as: mike, form: { repos: 'https://github.com/mike/site' }, headers: SAME }); } finally { db.query = orig.query; db.maybe = orig.maybe; }
            assert.strictEqual(cut, 1);
            assert.strictEqual(first.status, 500);
            const started = await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester = $1', [mikeOwner]);
            assert.strictEqual(started.length, 1, 'the task had started');
            await t.waitFor(started[0].id);
            const waiting = await t.get('/me/feed-requests', { as: mike });
            assert.strictEqual(actionFor(waiting.text, 'Add a footer'), url, 'it still waits for its approve to finish');
            assert.ok(/<textarea name="repos"[^>]*>https:\/\/github.com\/mike\/site<\/textarea>/.test(waiting.text), 'with the repository the claim named');
            // A retry naming another repository still finishes the claim: the claim's repository is the one approved.
            const retry = await t.get(url, { as: mike, form: { repos: 'https://github.com/mike/other' }, headers: SAME });
            assert.strictEqual(retry.status, 303, `the retry finishes the approve (got ${retry.status})`);
            assert.strictEqual(await approvedTask(mikeOwner, mikeAgent.id, 'obs_mike'), started[0].id, 'it is the task that already started');
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester = $1', [mikeOwner])).length, 1, 'no second task');
            assert.strictEqual(codesCalls.length, before, 'nothing ran before its owner\'s yes');
            const [{ task_id: approved }] = await yes('obs_mike', mikeAgent.id, mikeOwner);
            await t.waitFor(approved);
            assert.strictEqual(codesCalls.length, before + 1, 'Codes ran once');
            assert.strictEqual(repoIn(codesCalls.at(-1).task), 'https://github.com/mike/site');
            assert.ok((await t.get('/me/feed-requests', { as: mike })).text.includes(`href="/tasks/${approved}"`), 'the page links it');
            assert.strictEqual((await t.get(url, { as: mike, form: { repos: 'https://github.com/mike/site' }, headers: SAME })).status, 409, 'and then it is approved');
        });

        // A person's own held requests, seeded as the fabric keeps them: Triggers (with their review windows) in the
        // aggregate, observe records in its SQL mirror.
        const seed = async (who, row, items, extra = []) => {
            const st = initial();
            st.review_until = {};
            for (const it of items) {
                st.triggers[it.trigger] = trigger(it.trigger, it.text, it.post);
                if (it.until != null) st.review_until[it.trigger] = it.until;
            }
            await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [row.id, who, JSON.stringify(st)]);
            for (const r of [...items.map((it) => ({ ...held(it.seq, [it.trigger], [it.post]), id: it.id, at: it.at })), ...extra]) {
                await t.ctx.s.db.query(`INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, thread, rule_ids, record, created_at)
                    VALUES ($1, $2, $3, $4, $5, '{}', $6::jsonb, $7)`, [r.id, row.id, who, r.seq, r.thread, JSON.stringify(r), r.at]);
            }
        };

        await check('a held request is listed behind any number of newer removed ones', async () => {
            const lee = t.network.addUser('lee');
            const leeOwner = `user:${lee.subject}`;
            const leeAgent = await make(leeOwner, 'Patient');
            const gone = [];
            for (let i = 0; i < 60; i++) {
                const r = held(10 + i, [], [], { removed: 'source_turned_off', removed_at: at(40 * 60_000) });
                r.id = `obs_gone_${i}`; r.at = at(30 * 60_000 + i * 1000); r.thread = null;
                gone.push(r);
            }
            await seed(leeOwner, leeAgent, [{ id: 'obs_kept', seq: 1, trigger: 'trigger_kept', text: 'Add a contact form', post: 'https://openvibe.community/p/kept', at: at(60_000) }], gone);
            const res = await t.get('/me/feed-requests', { as: lee });
            assert.strictEqual(actionFor(res.text, 'Add a contact form'), `/me/feed-requests/${leeAgent.id}/obs_kept/approve`, 'the request still waiting is listed');
        });

        await check('a request past its review window is neither listed nor approved, before the fabric sweeps it', async () => {
            const eve = t.network.addUser('eve');
            const eveOwner = `user:${eve.subject}`;
            const eveAgent = await make(eveOwner, 'Reviewer');
            const now = t.ctx.s.now();
            await seed(eveOwner, eveAgent, [
                { id: 'obs_lapsed', seq: 1, trigger: 'trigger_lapsed', text: 'Rename the settings page', post: 'https://openvibe.community/p/lapsed', at: new Date(now - 3 * 86_400_000).toISOString(), until: now - 1000 },
                { id: 'obs_old', seq: 2, trigger: 'trigger_old', text: 'Add a sitemap to the site', post: 'https://openvibe.community/p/old', at: new Date(now - (feedReview.REVIEW_DAYS + 1) * 86_400_000).toISOString() },
                { id: 'obs_open', seq: 3, trigger: 'trigger_open', text: 'Add a print stylesheet', post: 'https://openvibe.community/p/open', at: new Date(now - 60_000).toISOString(), until: now + 86_400_000 },
            ]);
            const shown = await t.get('/me/feed-requests', { as: eve });
            assert.strictEqual(shown.status, 200);
            assert.ok(actionFor(shown.text, 'Add a print stylesheet'), 'the request inside its window waits');
            assert.ok(!shown.text.includes('Rename the settings page') && !shown.text.includes('/p/lapsed'), 'past its review_until: not listed');
            assert.ok(!shown.text.includes('Add a sitemap') && !shown.text.includes('/p/old'), `held more than ${feedReview.REVIEW_DAYS} days ago: not listed`);
            const before = codesCalls.length;
            for (const id of ['obs_lapsed', 'obs_old']) {
                const res = await t.get(`/me/feed-requests/${eveAgent.id}/${id}/approve`, { as: eve, form: { repos: 'https://github.com/eve/site' }, headers: SAME });
                assert.strictEqual(res.status, 404, `${id} cannot be approved`);
            }
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester = $1', [eveOwner])).length, 0, 'no task was made');
            assert.strictEqual(codesCalls.length, before, 'nothing reached Codes');
        });

        await check('an older request still waiting is shown before fifty newer approved ones, and the rest are on the next page', async () => {
            const pat = t.network.addUser('pat');
            const patOwner = `user:${pat.subject}`;
            const patAgent = await make(patOwner, 'Busy');
            const items = [{ id: 'obs_waiting', seq: 1, trigger: 'trigger_waiting', text: 'Add an RSS feed to the blog', post: 'https://openvibe.community/p/waiting', at: at(60_000) }];
            for (let i = 0; i < 50; i++) items.push({ id: `obs_done_${i}`, seq: 2 + i, trigger: `trigger_done_${i}`, text: `Approved request number ${i}`, post: `https://openvibe.community/p/done_${i}`, at: at(10 * 60_000 + i * 1000) });
            await seed(patOwner, patAgent, items);
            for (let i = 0; i < 50; i++) {
                await t.ctx.s.db.query('INSERT INTO actor_feed_approvals (owner, agent_id, observe_id, task_id, approved_at) VALUES ($1, $2, $3, $4, $5)',
                    [patOwner, patAgent.id, `obs_done_${i}`, `tsk_${String(i).padStart(26, '0')}`, t.ctx.s.iso()]);
            }
            const first = await t.get('/me/feed-requests', { as: pat });
            assert.strictEqual(first.status, 200);
            assert.strictEqual((first.text.match(/action="\/me\/feed-requests\//g) || []).length, 1, 'one approve button');
            assert.strictEqual(actionFor(first.text, 'Add an RSS feed to the blog'), `/me/feed-requests/${patAgent.id}/obs_waiting/approve`);
            assert.ok(first.text.indexOf('Add an RSS feed') < first.text.indexOf('Approved request number'), 'the waiting one first');
            assert.ok(first.text.includes('href="/me/feed-requests?from=50"'), 'a link to the next page');
            const shown = (first.text.match(/Approved request number \d+/g) || []).length;
            const second = await t.get('/me/feed-requests?from=50', { as: pat });
            assert.strictEqual(second.status, 200);
            const rest = (second.text.match(/Approved request number \d+/g) || []).length;
            assert.strictEqual(shown + rest, 50, `every approved request is on a page (${shown} + ${rest})`);
            assert.ok(second.text.includes('href="/me/feed-requests"'), 'a link back');
            assert.ok(!second.text.includes('from=100'), 'no page past the last');
        });

        await check('each link and the button on a request is at least 44 px both ways', async () => {
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'agents.css'), 'utf8');
            const rule = (sel) => (new RegExp(`${sel.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`).exec(css) || [, ''])[1];
            for (const sel of ['.pa-feed .pa-link', '.pa-feed .pa-btn']) {
                assert.match(rule(sel), /min-height: 44px/, `${sel} height`);
                assert.match(rule(sel), /min-width: 44px/, `${sel} width: a short agent name is still a 44 px target`);
            }
        });

        // Last: a direct coding task, which under unified code runs may reach the agent loop.
        await check('words that delete or pay ask first on a full-access coding task, even with no repository named', async () => {
            const kim = t.network.addUser('kim');
            const kimOwner = `user:${kim.subject}`;
            const before = codesCalls.length;
            const direct = await t.get('/api/v1/tasks', { as: kim, json: { task: 'Write a script that buys the domain and pays the invoice', agent: 'codes', level: 'full' }, headers: SAME });
            assert.strictEqual(direct.status, 201, direct.text);
            const directRow = await t.waitFor(direct.json().id);
            const directResult = typeof directRow.result === 'string' ? JSON.parse(directRow.result) : directRow.result;
            assert.match(directResult.answer, /Nothing has run: approve or decline it at https:\/\/openvibe\.actor\/me\/approvals\/apr_/);
            assert.strictEqual(codesCalls.length, before, 'a payment never reaches the machine unasked');
            const asks = await t.ctx.s.db.many('SELECT kind, categories FROM actor_approvals WHERE owner = $1', [kimOwner]);
            assert.strictEqual(asks.length, 1);
            assert.strictEqual(asks[0].kind, 'codes.task');
            assert.ok((typeof asks[0].categories === 'string' ? JSON.parse(asks[0].categories) : asks[0].categories).includes('money'), JSON.stringify(asks[0].categories));
            // Ordinary words with no repository still start at once (Codes makes the repository): nothing is asked.
            const plain = await t.get('/api/v1/tasks', { as: kim, json: { task: 'Write a small script that prints the date', agent: 'codes', level: 'full' }, headers: SAME });
            assert.strictEqual(plain.status, 201, plain.text);
            assert.strictEqual((await t.waitFor(plain.json().id)).state, 'succeeded');
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM actor_approvals WHERE owner = $1', [kimOwner])).length, 1, 'no ask for ordinary words');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
