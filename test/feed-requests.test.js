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

const SAME = { 'sec-fetch-site': 'same-origin' };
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
        await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [agent.id, owner, JSON.stringify(state)]);
        const held = (seq, ids, links, extra = {}) => ({ id: `obs_${seq}`, seq, at: `2026-12-22T10:0${seq}:00.000Z`, thread: `thread_${ids[0] || 'gone'}`, mode: 'observe', trigger_ids: ids, rule_ids: [],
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
            { ...held(9, ['trigger_h'], ['https://openvibe.community/p/post_10']), id: 'obs_ten', seq: 10, at: '2026-12-22T10:10:00.000Z' },
            { ...held(9, ['trigger_i'], ['https://openvibe.community/p/post_11']), id: 'obs_eleven', seq: 11, at: '2026-12-22T10:11:00.000Z' },
            { ...held(9, ['trigger_j'], ['https://openvibe.community/p/post_12']), id: 'obs_twelve', seq: 12, at: '2026-12-22T10:12:00.000Z' },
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

        await check('the approval suggests the repositories the words name, for the owner to check', async () => {
            const res = await t.get('/me/feed-requests', { as: ada });
            assert.ok(/<textarea name="repos"[^>]*>https:\/\/github.com\/ada\/site<\/textarea>/.test(res.text), 'the repository in the words is filled in');
            assert.ok(res.text.includes('Filled in from the request'));
        });

        await check('the owner names one to three repositories as https addresses, or nothing starts', async () => {
            for (const repos of ['', 'my site', 'http://github.com/ada/site', 'https://a.dev/x/1 https://a.dev/x/2 https://a.dev/x/3 https://a.dev/x/4']) {
                const res = await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { repos }, headers: SAME });
                assert.strictEqual(res.status, 422, repos);
                assert.ok(res.text.includes('role="alert"'));
            }
            assert.strictEqual(codesCalls.length, 0);
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*) FROM actor_feed_approvals')), 0, 'no claim is left behind');
        });

        let taskIds;
        await check('approving starts one task for each repository the owner named, once, and only there', async () => {
            const res = await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { repos: 'https://github.com/ada/site\nhttps://github.com/ada/docs.git' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            assert.strictEqual(res.headers.get('location'), '/me/feed-requests#obs_1');
            const saved = await t.ctx.s.db.maybe('SELECT task_id, tasks FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, 'obs_1']);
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
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM actor_approvals WHERE owner = $1', [owner])).length, 0, 'it does not ask a second time');
            const again = await t.get('/me/feed-requests/obs_1/approve', { as: ada, form: { repos: 'https://github.com/ada/site' }, headers: SAME });
            assert.strictEqual(again.status, 409);
            assert.strictEqual(codesCalls.length, 2, 'a second approve starts nothing');
        });

        await check('the page shows each repository\'s progress, with its task', async () => {
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.ok(!page.text.includes('action="/me/feed-requests/obs_1/approve"'));
            assert.ok(page.text.includes('github.com/ada/site') && page.text.includes('github.com/ada/docs'));
            for (const id of taskIds) assert.ok(page.text.includes(`href="/tasks/${id}"`));
            for (const id of taskIds) assert.strictEqual((await t.get(`/tasks/${id}`, { as: ada })).status, 200, 'the owner opens each task');
            assert.strictEqual((page.text.match(/data-state="succeeded">Done</g) || []).length, 2);
            assert.ok(!page.text.includes('/take-over/'), 'a finished task has nothing to take over');
            assert.ok(page.text.includes('action="/me/feed-requests/obs_2/approve"'), 'the other request still waits');
        });

        await check('the owner takes a running task over: it stops, and the page says where to carry on', async () => {
            const res = await t.get('/me/feed-requests/obs_2/approve', { as: ada, form: { repos: 'https://github.com/ada/slow' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const id = (await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, 'obs_2'])).task_id;
            await t.waitFor(id, ['running']);
            const live = await t.get('/me/feed-requests', { as: ada });
            assert.ok(live.text.includes('data-state="running">Working<'));
            assert.ok(live.text.includes(`action="/me/feed-requests/obs_2/take-over/${id}"`));
            assert.strictEqual((await t.get(`/me/feed-requests/obs_2/take-over/${id}`, { as: bo, form: { go: '1' }, headers: SAME })).status, 404, 'nobody else takes it over');
            assert.strictEqual((await t.get(`/me/feed-requests/obs_2/take-over/${taskIds[0]}`, { as: ada, form: { go: '1' }, headers: SAME })).status, 404, 'only this request\'s own tasks');
            const took = await t.get(`/me/feed-requests/obs_2/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(took.status, 303);
            assert.strictEqual((await t.waitFor(id)).state, 'cancelled');
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.ok(page.text.includes('You took it over'));
            // Where the link goes is the configured OpenVibe.Codes (config.services.codesPublicUrl), never "undefined/run".
            assert.ok(page.text.includes('href="https://codes.example.test/run" rel="noopener">Carry on in OpenVibe.Codes'), 'the link leads to Codes');
            assert.ok(!page.text.includes('undefined'));
            assert.ok(!page.text.includes('/take-over/'));
        });

        const runsOf = async (obs) => {
            const v = (await t.ctx.s.db.maybe('SELECT tasks FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, obs])).tasks;
            return typeof v === 'string' ? JSON.parse(v) : v;
        };
        // engine.cancel held until both clicks reached it: each read the request before the other wrote it.
        await check('two take-overs of one request at once both stay taken over', async () => {
            const res = await t.get('/me/feed-requests/obs_5/approve', { as: ada, form: { repos: 'https://github.com/ada/slow-one https://github.com/ada/slow-two' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const ids = (await runsOf('obs_5')).map((x) => x.task_id);
            for (const id of ids) await t.waitFor(id, ['running']);
            const real = t.ctx.engine.cancel;
            let reached = 0, release;
            const both = new Promise((ok) => { release = ok; });
            t.ctx.engine.cancel = async (id, by) => { reached += 1; if (reached === ids.length) release(); await both; return real(id, by); };
            let took;
            try {
                took = await Promise.all(ids.map((id) => t.get(`/me/feed-requests/obs_5/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME })));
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
            const res = await t.get('/me/feed-requests/obs_6/approve', { as: ada, form: { repos: 'https://github.com/ada/slow-last' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const [{ task_id: id }] = await runsOf('obs_6');
            await t.waitFor(id, ['running']);
            const real = t.ctx.engine.cancel;
            t.ctx.engine.cancel = async (tid, by) => { finish.get('https://github.com/ada/slow-last')(); await t.waitFor(tid); return real(tid, by); };
            let took;
            try {
                took = await t.get(`/me/feed-requests/obs_6/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            } finally { t.ctx.engine.cancel = real; }
            assert.strictEqual(took.status, 409);
            assert.strictEqual((await t.waitFor(id)).state, 'succeeded');
            assert.ok(!(await runsOf('obs_6'))[0].taken_over_at, 'not recorded as taken over');
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.strictEqual((page.text.match(/You took it over/g) || []).length, 3, 'no new take-over is shown');
        });
        const page = async () => (await t.get('/me/feed-requests', { as: ada })).text;
        // One request's panel: from its id to the next panel (or the page's end).
        const rowOf = (text, obs) => { const at = text.indexOf(`id="${obs}"`); const next = text.indexOf('<li class="pa-panel"', at); return text.slice(at, next > at ? next : undefined); };
        const taskOf = async (obs) => (await runsOf(obs))[0].task_id;
        const resultOf = (row) => (typeof row.result === 'string' ? JSON.parse(row.result) : row.result);

        // Actor's run ended with Codes still working: Actor records it as succeeded, but it is not done.
        await check('a task Codes still works on is shown as working, with Take over, not as done', async () => {
            const res = await t.get('/me/feed-requests/obs_7/approve', { as: ada, form: { repos: 'https://github.com/ada/handoff' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const id = await taskOf('obs_7');
            const row = await t.waitFor(id);
            assert.strictEqual(row.state, 'succeeded', 'Actor\'s own run is over');
            assert.strictEqual(resultOf(row).unfinished, true);
            const html = rowOf(await page(), 'obs_7');
            assert.ok(html.includes('data-state="running">Working<'), html);
            assert.ok(!html.includes('>Done<'), 'not done');
            assert.ok(html.includes(`action="/me/feed-requests/obs_7/take-over/${id}"`), 'Take over stays');
        });

        await check('taking over work Codes still holds needs Codes to say it stopped', async () => {
            const id = await taskOf('obs_7');
            codesStops.push(false);
            const refused = await t.get(`/me/feed-requests/obs_7/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(refused.status, 409);
            assert.ok(refused.text.includes('role="alert">OpenVibe.Codes did not confirm') && !rowOf(refused.text, 'obs_7').includes('You took it over'));
            assert.deepStrictEqual(codesCancels.at(-1), { requester: owner, taskId: HANDOFF }, 'Codes is asked to stop its own task, as the owner');
            assert.ok(!(await runsOf('obs_7'))[0].taken_over_at, 'not recorded as taken over');
            assert.ok((await page()).includes(`action="/me/feed-requests/obs_7/take-over/${id}"`), 'it can be tried again');
            const took = await t.get(`/me/feed-requests/obs_7/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(took.status, 303);
            assert.strictEqual(typeof (await runsOf('obs_7'))[0].taken_over_at, 'string');
            assert.ok(rowOf(await page(), 'obs_7').includes('You took it over'));
        });

        // The cancel went to Codes and Codes did not confirm it stopped: the machine can keep editing after the owner resumes.
        await check('a stop Codes did not confirm is not "You took it over", and it can be tried again', async () => {
            const res = await t.get('/me/feed-requests/obs_9/approve', { as: ada, form: { repos: 'https://github.com/ada/stubborn' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const id = await taskOf('obs_9');
            await t.waitFor(id, ['running']);
            const refused = await t.get(`/me/feed-requests/obs_9/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(refused.status, 409, JSON.stringify(await t.ctx.s.db.maybe('SELECT state, error_code, result FROM tasks WHERE id = $1', [id])));
            assert.ok(refused.text.includes('role="alert">OpenVibe.Codes did not confirm that it stopped the job on your machine') && !rowOf(refused.text, 'obs_9').includes('You took it over'));
            const row = await t.waitFor(id);
            assert.strictEqual(row.state, 'cancelled', 'Actor\'s run is over');
            assert.strictEqual(resultOf(row).handoff.task_id, STUBBORN, 'the task keeps where the machine still works');
            assert.strictEqual(resultOf(row).handoff.state, 'unknown', 'not said as stopped');
            assert.ok(!(await runsOf('obs_9'))[0].taken_over_at);
            const html = rowOf(await page(), 'obs_9');
            assert.ok(html.includes('data-state="unknown">') && !html.includes('You took it over') && !html.includes('>Done<'), html);
            assert.ok(html.includes(`action="/me/feed-requests/obs_9/take-over/${id}"`), 'Take over stays until Codes stops it');
            // Tried again: the task's own repeat Stop (engine.js repeatStop) asks Codes, as the owner, and keeps its answer.
            codesStops.push(true);
            const again = await t.get(`/me/feed-requests/obs_9/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(again.status, 303);
            assert.deepStrictEqual(codesCancels.at(-1), { requester: owner, taskId: STUBBORN });
            assert.strictEqual(resultOf(await t.waitFor(id)).handoff.state, 'cancelled', 'the task now says it stopped too');
            assert.ok(rowOf(await page(), 'obs_9').includes('You took it over'));
        });

        // The stop reached a Codes task that had already finished: nothing was stopped, so nothing was taken over.
        await check('a take-over that finds the Codes task already ended is not "You took it over"', async () => {
            const res = await t.get('/me/feed-requests/obs_ten/approve', { as: ada, form: { repos: 'https://github.com/ada/ended' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const id = await taskOf('obs_ten');
            await t.waitFor(id, ['running']);
            const took = await t.get(`/me/feed-requests/obs_ten/take-over/${id}`, { as: ada, form: { go: '1' }, headers: SAME });
            assert.strictEqual(took.status, 409);
            assert.ok(took.text.includes('role="alert">It had already ended on your machine (succeeded)'), took.text.slice(0, 400));
            assert.ok(!(await runsOf('obs_ten'))[0].taken_over_at, 'not recorded as taken over');
            assert.ok(!rowOf(await page(), 'obs_ten').includes('You took it over'));
        });

        // A pending mandatory approval ends Actor's task as succeeded too, before anything has started.
        let asked;
        await check('a task that waits for its owner\'s approval is not done, and approving keeps it in the request', async () => {
            const before = codesCalls.length;
            const res = await t.get('/me/feed-requests/obs_8/approve', { as: ada, form: { repos: 'https://github.com/ada/floor' }, headers: SAME });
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
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, 'obs_8'])).task_id, next);
            assert.ok((await page()).includes(`href="/tasks/${next}"`));
            assert.strictEqual(loopCalls.length, 0, 'no model read the stranger\'s words');
        });

        // Main's one-yes-one-task rule (approval:<id> as the idempotency key) holds for a Feed task's approval too: two
        // yeses at once (a double click, the page and the Action Center) start one coding task, it stays a Feed task,
        // and the request follows that one task.
        await check('two yeses at once on a Feed task\'s approval start one task, and the request follows it', async () => {
            const res = await t.get('/me/feed-requests/obs_eleven/approve', { as: ada, form: { repos: 'https://github.com/ada/lock' }, headers: SAME });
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
            await t.waitFor(ids[0]);
            // A deletion is on the always-ask floor, so the approved task may ask again; it never starts twice.
            assert.ok(codesCalls.length - before <= 1, `at most one start on the machine: ${codesCalls.length - before}`);
            const runs = await runsOf('obs_eleven');
            assert.deepStrictEqual(runs.map((r) => r.task_id), [ids[0]], 'the request follows the one task');
        });

        // The yes is written in the task's own transaction, only over a request still pending (PR #952), and the request
        // follows the new task inside that same claim: a no that lands while the yes is making the task wins, nothing
        // starts, and the request stays on the task that asked.
        await check('a no that lands while a Feed task\'s yes is making the task wins, and the request stays where it was', async () => {
            const res = await t.get('/me/feed-requests/obs_twelve/approve', { as: ada, form: { repos: 'https://github.com/ada/race' }, headers: SAME });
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
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, 'obs_twelve'])).task_id, first);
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
            const obs = /id="(observe_\d+)"/.exec(text.slice(text.indexOf('Please add a light theme') - 600));
            assert.ok(obs, 'its record id');
            const before = codesCalls.length;
            const res = await t.get(`/me/feed-requests/${obs[1]}/approve`, { as: ada, form: { repos: 'https://github.com/ada/overlay' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            await t.waitFor(await taskOf(obs[1]));
            assert.strictEqual(codesCalls.length, before + 1);
            assert.strictEqual(repoIn(codesCalls.at(-1).task), 'https://github.com/ada/overlay');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
