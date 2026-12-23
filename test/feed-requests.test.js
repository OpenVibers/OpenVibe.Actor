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
const feedReview = require('../server/fabric/feed-review');
const fs = require('fs');
const path = require('path');

const SAME = { 'sec-fetch-site': 'same-origin' };
// The requests are held within the last hour: a held request lapses REVIEW_DAYS after it was held.
const BASE = Date.now() - 3600_000;
const at = (ms) => new Date(BASE + ms).toISOString();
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
        const held = (seq, ids, links, extra = {}) => ({ id: `obs_${seq}`, seq, at: at(seq * 60_000), thread: `thread_${ids[0] || 'gone'}`, mode: 'observe', trigger_ids: ids, rule_ids: [],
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

        await check('approving starts it once as the owner\'s own coding task, with the post it came from', async () => {
            const res = await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { decision: 'approve' }, headers: SAME });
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
            const again = await t.get(`/me/feed-requests/${agent.id}/obs_1/approve`, { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(again.status, 409);
            assert.strictEqual(codesCalls.length, 1, 'a second approve starts nothing');
            const page = await t.get('/me/feed-requests', { as: ada });
            assert.ok(page.text.includes(`href="/tasks/${taskId}"`) && !page.text.includes(`action="/me/feed-requests/${agent.id}/obs_1/approve"`));
            assert.ok(page.text.includes(`action="/me/feed-requests/${agent.id}/obs_2/approve"`), 'the other request still waits');
        });

        // Observe record ids are numbered per agent (fabric/engine.js recordObserve: observe_1, observe_2, …), so two
        // agents, of one person or of two, hold requests with the same id. Each is seeded in its own aggregate and goes
        // to SQL through the fabric's own mirror (service.js), as a held request does.
        const actionFor = (text, words) => {
            const at = text.indexOf(words);
            const m = at < 0 ? null : /action="([^"]+)"/.exec(text.slice(at));
            return m ? m[1] : null;
        };
        const hold = async (who, row, text, post) => {
            const st = initial();
            st.triggers.trigger_1 = trigger('trigger_1', text, post);
            st.observe = [held(1, ['trigger_1'], [post])]; st.observe_seq = 1;
            await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [row.id, who, JSON.stringify(st)]);
            await t.ctx.fabric.command(who, row.id, 'tick');
        };
        const make = async (who, name) => (await personal.create(t.ctx.s, t.config, who, { name, instructions: 'Do what is asked.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 5, schedule: 'off', status: 'active' })).row;
        const boOwner = `user:${bo.subject}`;
        const boAgent = await make(boOwner, 'Logo maker');
        const fixer = await make(owner, 'Fixer');
        const writer = await make(owner, 'Writer');
        await hold(boOwner, boAgent, 'Bo would like a new logo', 'https://openvibe.community/p/post_bo');
        await hold(owner, fixer, 'Translate the README to French', 'https://openvibe.community/p/post_fr');
        await hold(owner, writer, 'Write a changelog entry for the release', 'https://openvibe.community/p/post_cl');

        await check('a request whose record id another agent also uses is listed, for its own owner only, and starts its own task', async () => {
            const mine = await t.get('/me/feed-requests', { as: ada });
            assert.ok(mine.text.includes('Translate the README to French'), 'the Fixer\'s request is listed although Bo\'s agent has a record with its id');
            assert.ok(mine.text.includes('Write a changelog entry'), 'the Writer\'s request is listed although the Fixer has a record with its id');
            assert.ok(!mine.text.includes('Bo would like'), 'not another person\'s request');
            const theirs = await t.get('/me/feed-requests', { as: bo });
            assert.ok(theirs.text.includes('Bo would like a new logo') && !theirs.text.includes('French'));
            const fr = actionFor(mine.text, 'Translate the README to French');
            const cl = actionFor(mine.text, 'Write a changelog entry');
            assert.ok(fr && cl && fr !== cl, `one approve each: ${fr} ${cl}`);
            assert.strictEqual((await t.get(fr, { as: bo, form: { decision: 'approve' }, headers: SAME })).status, 404, 'Bo cannot approve Ada\'s request');
            const before = codesCalls.length;
            const res = await t.get(fr, { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const frTask = /\/tasks\/(tsk_[0-9A-Z]{26})/.exec(res.headers.get('location'))[1];
            assert.strictEqual((await t.waitFor(frTask)).state, 'succeeded');
            assert.strictEqual(codesCalls.length, before + 1);
            assert.ok(codesCalls.at(-1).task.startsWith('Translate the README to French'), codesCalls.at(-1).task);
            const after = await t.get('/me/feed-requests', { as: ada });
            assert.ok(actionFor(after.text, 'Write a changelog entry'), 'the Writer\'s request with the same id still waits');
            const res2 = await t.get(actionFor(after.text, 'Write a changelog entry'), { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(res2.status, 303, 'approving the second agent\'s request is not taken for the first one\'s');
            const clTask = /\/tasks\/(tsk_[0-9A-Z]{26})/.exec(res2.headers.get('location'))[1];
            assert.notStrictEqual(clTask, frTask);
            assert.strictEqual((await t.waitFor(clTask)).state, 'succeeded');
            assert.ok(codesCalls.at(-1).task.startsWith('Write a changelog entry'), codesCalls.at(-1).task);
            const done2 = await t.get('/me/feed-requests', { as: ada });
            assert.ok(done2.text.includes(`href="/tasks/${frTask}"`) && done2.text.includes(`href="/tasks/${clTask}"`), 'each request links its own task');
            assert.ok(actionFor((await t.get('/me/feed-requests', { as: bo })).text, 'Bo would like a new logo'), 'Bo\'s request still waits');
        });

        await check('an approve cut off after its task started is finished by a retry, with no second task', async () => {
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
            assert.ok(url);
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
            try { first = await t.get(url, { as: mike, form: { decision: 'approve' }, headers: SAME }); } finally { db.query = orig.query; db.maybe = orig.maybe; }
            assert.strictEqual(cut, 1);
            assert.strictEqual(first.status, 500);
            const started = await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester = $1', [mikeOwner]);
            assert.strictEqual(started.length, 1, 'the task had started');
            await t.waitFor(started[0].id);
            const retry = await t.get(url, { as: mike, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(retry.status, 303, `the retry finishes the approve (got ${retry.status})`);
            assert.strictEqual(retry.headers.get('location'), `/tasks/${started[0].id}`, 'it is the task that already started');
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester = $1', [mikeOwner])).length, 1, 'no second task');
            assert.strictEqual(codesCalls.length, before + 1, 'Codes ran once');
            assert.ok((await t.get('/me/feed-requests', { as: mike })).text.includes(`href="/tasks/${started[0].id}"`), 'the page links it');
        });

        await check('a held request is listed behind any number of newer removed ones', async () => {
            for (let i = 0; i < 60; i++) {
                const r = held(10 + i, [], [], { removed: 'source_turned_off', removed_at: '2026-12-22T12:00:00.000Z' });
                r.id = `obs_gone_${i}`; r.at = at(30 * 60_000 + i * 1000);
                await t.ctx.s.db.query(`INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, thread, rule_ids, record, created_at)
                    VALUES ($1, $2, $3, $4, $5, '{}', $6::jsonb, $7)`, [r.id, agent.id, owner, r.seq, null, JSON.stringify(r), r.at]);
            }
            const res = await t.get('/me/feed-requests', { as: ada });
            assert.ok(actionFor(res.text, 'Fix the typo on the home page'), 'the request still waiting is listed');
        });

        // A person's own held requests, seeded as the fabric keeps them: Triggers (with their review windows) in the
        // aggregate, observe records in its SQL mirror.
        const seed = async (who, row, items) => {
            const st = initial();
            st.review_until = {};
            for (const it of items) {
                st.triggers[it.trigger] = trigger(it.trigger, it.text, it.post);
                if (it.until != null) st.review_until[it.trigger] = it.until;
            }
            await t.ctx.s.db.query('INSERT INTO actor_work_fabric (agent_id, owner, state) VALUES ($1, $2, $3::jsonb)', [row.id, who, JSON.stringify(st)]);
            for (const it of items) {
                const r = held(it.seq, [it.trigger], [it.post]);
                r.id = it.id; r.at = it.at;
                await t.ctx.s.db.query(`INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, thread, rule_ids, record, created_at)
                    VALUES ($1, $2, $3, $4, $5, '{}', $6::jsonb, $7)`, [r.id, row.id, who, r.seq, r.thread, JSON.stringify(r), r.at]);
            }
        };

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
            const page = await t.get('/me/feed-requests', { as: eve });
            assert.strictEqual(page.status, 200);
            assert.ok(actionFor(page.text, 'Add a print stylesheet'), 'the request inside its window waits');
            assert.ok(!page.text.includes('Rename the settings page') && !page.text.includes('/p/lapsed'), 'past its review_until: not listed');
            assert.ok(!page.text.includes('Add a sitemap') && !page.text.includes('/p/old'), `held more than ${feedReview.REVIEW_DAYS} days ago: not listed`);
            const before = codesCalls.length;
            for (const id of ['obs_lapsed', 'obs_old']) {
                const res = await t.get(`/me/feed-requests/${eveAgent.id}/${id}/approve`, { as: eve, form: { decision: 'approve' }, headers: SAME });
                assert.strictEqual(res.status, 404, `${id} cannot be approved`);
            }
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester = $1', [eveOwner])).length, 0, 'no task was made');
            assert.strictEqual(codesCalls.length, before, 'nothing reached Codes');
        });

        await check('words that delete or pay ask first, even with no repository named', async () => {
            const kim = t.network.addUser('kim');
            const kimOwner = `user:${kim.subject}`;
            const kimAgent = await make(kimOwner, 'Cleaner');
            await seed(kimOwner, kimAgent, [
                { id: 'obs_del', seq: 1, trigger: 'trigger_del', text: 'Delete the old backups and wipe the logs folder', post: 'https://openvibe.community/p/del', at: at(5 * 60_000) },
            ]);
            const before = codesCalls.length;
            const res = await t.get(`/me/feed-requests/${kimAgent.id}/obs_del/approve`, { as: kim, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const row = await t.waitFor(/\/tasks\/(tsk_[0-9A-Z]{26})/.exec(res.headers.get('location'))[1]);
            const result = typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
            assert.match(result.answer, /Nothing has run: approve or decline it at https:\/\/openvibe\.actor\/me\/approvals\/apr_/);
            assert.strictEqual(codesCalls.length, before, 'a deletion never reaches the machine unasked');
            const asks = await t.ctx.s.db.many('SELECT kind, categories FROM actor_approvals WHERE owner = $1', [kimOwner]);
            assert.strictEqual(asks.length, 1);
            assert.strictEqual(asks[0].kind, 'codes.task');
            assert.ok((typeof asks[0].categories === 'string' ? JSON.parse(asks[0].categories) : asks[0].categories).includes('delete'));

            // The same on the direct path: a full-access coding task with no repository, and money in its words.
            const direct = await t.get('/api/v1/tasks', { as: kim, json: { task: 'Write a script that buys the domain and pays the invoice', agent: 'codes', level: 'full' }, headers: SAME });
            assert.strictEqual(direct.status, 201, direct.text);
            const directRow = await t.waitFor(direct.json().id);
            const directResult = typeof directRow.result === 'string' ? JSON.parse(directRow.result) : directRow.result;
            assert.match(directResult.answer, /Nothing has run/);
            assert.strictEqual(codesCalls.length, before, 'a payment never reaches the machine unasked');

            // Ordinary words with no repository still start at once (Codes makes the repository).
            const plain = await t.get('/api/v1/tasks', { as: kim, json: { task: 'Write a small script that prints the date', agent: 'codes', level: 'full' }, headers: SAME });
            assert.strictEqual(plain.status, 201, plain.text);
            assert.strictEqual((await t.waitFor(plain.json().id)).state, 'succeeded');
            assert.strictEqual(codesCalls.length, before + 1);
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
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
