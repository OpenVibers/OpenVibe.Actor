'use strict';
/**
 * Plan card 17 (AW-05): a coding task waiting for the person's yes says "Waiting for your approval", not Done, in the
 * chat, the sidebar and the task page; a page opened later (a reopened browser) says where that yes stands now and
 * links the task it started. Actor restarting is not a stop: the machine goes on, and the boot follows the same Codes
 * task again with the same task key, so Codes answers the task it has and nothing starts twice. A task Codes never
 * confirmed is not sent at boot.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const approvals = require('../server/agents/approvals');
const { createCodes } = require('../server/agents/codes');
const approvalFollow = require('../server/tasks/approval-follow');

const SAME = { 'sec-fetch-site': 'same-origin' };
const CODES_TASK = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';

/** A fake OpenVibe.Codes that keeps one task per idempotency key, as its unique index does. */
function fakeCodes() {
    const byKey = new Map();
    const calls = [];
    let reads = 0;
    const task = (state) => ({ id: CODES_TASK, state, url: `https://openvibe.codes/run/tasks/${CODES_TASK}`,
        ...(state === 'succeeded' ? { result: { ok: true, agents: ['deepseek'], summary: 'Fixed the bug.', files: [{ path: 'README', added: 1, removed: 0 }] } } : {}) });
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ method: init.method || 'GET', path: u.pathname, body });
        if (u.pathname === '/api/v1/tasks' && init.method === 'POST') {
            const key = body && body.idempotency_key;
            if (key && byKey.has(key)) return reply(200, { task: task(byKey.get(key)), created: false });
            byKey.set(key, 'queued');
            return reply(201, { task: task('queued'), created: true });
        }
        if (u.pathname === `/api/v1/tasks/${CODES_TASK}` && (init.method || 'GET') === 'GET') return reply(200, task(reads++ ? 'succeeded' : 'running'));
        if (u.pathname.endsWith('/cancel')) return reply(200, task('cancelled'));
        if (u.pathname === '/oauth/token') return reply(200, { access_token: 'svc', token_type: 'Bearer', expires_in: 3600 });
        // OpenVibe.Git: a repository of that name exists already (Actor made it before it restarted).
        if (u.host === 'git.test' && u.pathname === '/api/v1/repos' && init.method === 'POST') return reply(409, { detail: 'That repository already exists.' });
        return reply(404, { code: 'not_found' });
    };
    return { byKey, calls, fetchImpl };
}

(async () => {
    await check('Actor restarting cancels no coding task on the machine; a Stop still does', async () => {
        const config = { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 180_000, services: { codesUrl: 'http://codes.test' } };
        const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc' }) };
        // A restart is not a Stop (main's rule, #885): the boot follows the engine's own run again, and any other run
        // (the loop's codes_task, a run past the resume cap) ends with its Codes link, so nothing is cancelled on shutdown.
        for (const [reason, expected] of [['shutdown', 0], ['cancelled', 1]]) {
            const fake = fakeCodes();
            const ac = new AbortController();
            const codes = createCodes({ config, tokens, fetchImpl: fake.fetchImpl, pollMs: 1, sleep: async () => { ac.abort(reason); } });
            await assert.rejects(codes.adapter({ task: 'In https://github.com/ada/site fix the bug.', requester: 'user:usr_01M4W5JBFEG3QG9ER8W1A2K0RX', taskId: 'tsk_01M4XENCR31NXDJQYDCCW2J9AA', signal: ac.signal, emit: async () => {} }), /cancelled/);
            const cancels = fake.calls.filter((c) => c.path.endsWith('/cancel')).length;
            assert.strictEqual(cancels, expected, reason);
        }
    });

    const fake = fakeCodes();
    const config = { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 180_000, services: { codesUrl: 'http://codes.test', gitUrl: 'http://git.test' } };
    const codes = createCodes({ config, tokens: { authHeaders: async () => ({ Authorization: 'Bearer svc' }) }, fetchImpl: fake.fetchImpl, pollMs: 1, sleep: async () => {} });
    // The adapter the engine calls; the shutdown check swaps in one whose wait lasts until Actor stops.
    let codesNow = codes;
    const t = await boot({
        env: { ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_UNIFIED_CODE_RUNS: '0' },
        adapters: {
            checkers: { openai: async () => ({ text: '{"ok":true,"reason":"reports the change"}', cost_usd: 0 }) },
            run: { codes: (args) => codesNow.adapter(args) },
        },
    });
    try {
        const ada = t.network.addUser('ada');
        const owner = `user:${ada.subject}`;
        const agent = (await personal.create(t.ctx.s, t.config, owner, { name: 'Fixer', instructions: 'In https://github.com/ada/site fix the failing bug in the repository.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 10, schedule: 'off', status: 'active' })).row;
        const ask = async () => {
            const out = await personal.run(t.ctx, agent, 'The build broke.');
            const row = await t.waitFor(out.task.id);
            const result = typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
            return { id: row.id, approval: result.approval.id };
        };

        let first;
        let no;
        let old;
        let startedId;
        await check('a coding task waiting for a yes says so in the chat, the sidebar and the task page, not Done', async () => {
            first = await ask();
            const chat = await t.get(`/chat/${first.id}`, { as: ada });
            assert.strictEqual(chat.status, 200);
            assert.match(chat.text, /Waiting for your approval\./);
            assert.ok(chat.text.includes(`href="/me/approvals/${first.approval}"`), 'the card links the decision');
            assert.match(chat.text, /ovk-sidebar-dot is-needs/, 'the sidebar marks the chat as needing the person');
            const details = await t.get(`/tasks/${first.id}?view=details`, { as: ada });
            assert.match(details.text, /pill pill-needs_you">Waiting for your approval</);
            assert.doesNotMatch(details.text, /class="pill pill-succeeded">Done</);
            assert.strictEqual(fake.calls.length, 0, 'nothing reached Codes');
        });

        await check('reopened after the yes, the chat follows the task that yes started', async () => {
            const res = await t.get(`/me/approvals/${first.approval}`, { as: ada, form: { decision: 'approve' }, headers: SAME });
            assert.strictEqual(res.status, 303);
            const started = /\/tasks\/(tsk_[0-9A-Z]{26})/.exec(res.headers.get('location'))[1];
            startedId = started;
            assert.strictEqual((await t.waitFor(started)).state, 'succeeded');
            const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks');
            assert.deepStrictEqual(posts.map((c) => c.body.idempotency_key), [started], 'the started task\u2019s id is the Codes task key');
            const chat = await t.get(`/chat/${first.id}`, { as: ada });
            assert.match(chat.text, /Approved\.<\/b> The coding task started, and it is done\./);
            assert.ok(chat.text.includes(`href="/chat/${started}"`), 'Follow it links the started task');
            assert.doesNotMatch(chat.text, /Waiting for your approval/);
        });

        await check('a declined or expired yes says nothing ran', async () => {
            no = await ask();
            await t.get(`/me/approvals/${no.approval}`, { as: ada, form: { decision: 'decline' }, headers: SAME });
            assert.match((await t.get(`/chat/${no.id}`, { as: ada })).text, /Declined\.<\/b> Nothing ran\./);
            old = await ask();
            await t.ctx.s.db.query('UPDATE actor_approvals SET expires_at = $2 WHERE id = $1', [old.approval, '2000-01-01T00:00:00.000Z']);
            assert.match((await t.get(`/chat/${old.id}`, { as: ada })).text, /Expired\.<\/b> Nothing ran\./);
            assert.strictEqual((await approvals.get(t.ctx.s, owner, old.approval)).state, 'expired');
        });

        await check('two yeses at once start one coding task, and the turn follows that one', async () => {
            // A double click, or the approvals page and the Action Center deciding together: both find the request
            // pending. Before, each started its own coding task on the person's machine and the card linked the last.
            const twice = await ask();
            const before = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks').length;
            const outs = await Promise.all([1, 2].map(() => approvals.decide(t.ctx, owner, twice.approval, 'approve')));
            const ids = outs.map((o) => o.task && o.task.id);
            assert.ok(ids[0] && ids[0] === ids[1], `both yeses answer the same task: ${JSON.stringify(outs.map((o) => o.error || o.task.id))}`);
            const started = await t.ctx.s.db.many("SELECT id FROM tasks WHERE requester = $1 AND agent = 'codes' AND created_at >= $2 AND id <> $3",
                [owner, (await t.ctx.s.db.maybe('SELECT created_at FROM tasks WHERE id = $1', [twice.id])).created_at, twice.id]);
            assert.deepStrictEqual(started.map((r) => r.id), [ids[0]], 'one coding task');
            assert.strictEqual((await t.waitFor(ids[0])).state, 'succeeded');
            const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks').slice(before);
            assert.deepStrictEqual(posts.map((c) => c.body.idempotency_key), [ids[0]], 'one start on the machine');
            assert.strictEqual((await approvals.get(t.ctx.s, owner, twice.approval)).result_task_id, ids[0]);
            assert.ok((await t.get(`/chat/${twice.id}`, { as: ada })).text.includes(`href="/chat/${ids[0]}"`), 'Follow it links the one task');
            // A later yes (a retry after a timeout) is refused, and starts nothing either.
            const again = await approvals.decide(t.ctx, owner, twice.approval, 'approve');
            assert.strictEqual(again.status, 409);
            assert.strictEqual(fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks').length, before + 1);
        });

        await check('after a restart, a started coding task is followed again with the same key; nothing starts twice', async () => {
            const db = t.ctx.s.db;
            const at = new Date().toISOString();
            const insert = (id) => db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at, agent, level)
                VALUES ($1, $2, 'In https://github.com/ada/site fix the failing bug.', 'balanced', 0, 1, 'running', $3, 'codes', 'full')`, [id, owner, at]);
            const live = 'tsk_01M4XENCR31NXDJQYDCCW2J9B1';
            const unsent = 'tsk_01M4XENCR31NXDJQYDCCW2J9B2';
            await insert(live);
            await insert(unsent);
            // Before the restart: Codes took the live task (its start is in the events) and the machine still works on it.
            fake.byKey.clear();
            fake.byKey.set(live, 'running');
            await db.query(`INSERT INTO task_events (task_id, seq, body) VALUES ($1, 1, $2::jsonb)`,
                [live, JSON.stringify({ kind: 'output', step: 'tool_result', tool: 'codes.task.start', agent: 'codes', text: `Your machine is working on it: https://openvibe.codes/run/tasks/${CODES_TASK}`, at })]);
            await db.query('UPDATE tasks SET last_seq = 1 WHERE id = $1', [live]);
            fake.calls.length = 0;
            const boot = await t.ctx.engine.resumeInterrupted();
            assert.ok(boot.resumed.includes(live), JSON.stringify(boot));
            assert.ok(boot.failed.includes(unsent), 'a task Codes never confirmed is not sent at boot');
            const row = await t.waitFor(live);
            assert.strictEqual(row.state, 'succeeded', `${row.error_code}: ${row.error_detail}`);
            assert.match(row.result.answer, /Done on your machine/);
            const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks');
            assert.deepStrictEqual(posts.map((c) => c.body.idempotency_key), [live], 'one start, with the same key');
            assert.strictEqual(fake.byKey.size, 1, 'one Codes task');
            assert.ok(!fake.calls.some((c) => c.path.endsWith('/cancel')));
            assert.ok(!fake.calls.some((c) => c.body && c.body.idempotency_key === unsent));
            const said = (await db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [live]))
                .map((e) => (typeof e.body === 'string' ? JSON.parse(e.body) : e.body).text || '').join('\n');
            assert.match(said, /Actor restarted\. Your machine went on with the coding task/);
            assert.match(said, /Following the same coding task on your machine: nothing new was started\./);
            assert.strictEqual((await db.maybe('SELECT state FROM tasks WHERE id = $1', [unsent])).state, 'failed');
        });

        // A row as Actor left it when it stopped: a coding task pinned to Codes whose start Codes confirmed. `by` is the
        // agent that wrote the events (the engine's own Codes run writes 'codes'; the loop's codes_task writes the loop's).
        const leftOpen = async (id, { task, state = 'running', resumes = 0, repo, by = 'codes' }) => {
            const db = t.ctx.s.db;
            const at = new Date().toISOString();
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at, agent, level, resumes)
                VALUES ($1, $2, $3, 'balanced', 0, 1, $4, $5, 'codes', 'full', $6)`, [id, owner, task, state, at, resumes]);
            await db.query('INSERT INTO task_events (task_id, seq, body) VALUES ($1, 1, $2::jsonb), ($1, 2, $3::jsonb)', [id,
                JSON.stringify({ kind: 'output', step: 'tool_call', tool: 'codes.task.start', agent: by, input: repo, at }),
                JSON.stringify({ kind: 'output', step: 'tool_result', tool: 'codes.task.start', agent: by, text: `Your machine is working on it: https://openvibe.codes/run/tasks/${CODES_TASK}`, at })]);
            await db.query('UPDATE tasks SET last_seq = 2 WHERE id = $1', [id]);
            fake.byKey.clear();
            fake.byKey.set(id, 'running');
            fake.calls.length = 0;
        };
        const startsOf = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks');

        await check('after a restart, work in a repository Actor made for it is followed in that repository, not refused', async () => {
            // "Write a small script" names no repository: the first run made a private one on OpenVibe Git and sent that
            // to Codes. Making it again at boot is refused (the name exists), and the boot said "Name the repository to
            // work on" and failed the task while the machine went on with it.
            const id = 'tsk_01M4XENCR31NXDJQYDCCW2J9D1';
            const made = 'https://git.openvibe.codes/ada/small-script-j9d1';
            await leftOpen(id, { task: 'Write a small script that prints the date.', repo: made });
            const boot = await t.ctx.engine.resumeInterrupted();
            assert.ok(boot.resumed.includes(id), JSON.stringify(boot));
            const row = await t.waitFor(id);
            assert.strictEqual(row.state, 'succeeded', `${row.error_code}: ${row.error_detail}`);
            assert.deepStrictEqual(startsOf().map((c) => [c.body.idempotency_key, c.body.repo]), [[id, made]], 'the same key, in the same repository');
            assert.ok(!fake.calls.some((c) => c.path === '/api/v1/repos'), 'no second repository is made');
            assert.strictEqual(fake.byKey.size, 1, 'one Codes task');
        });

        await check('restarted again before the follow ran, the task is still followed, and that wait does not count as a resume', async () => {
            // The boot queued the follow, and Actor stopped again before it ran (the queue was full, or a second
            // deploy). Codes still has the task: failing it said "ask again" while the machine went on.
            const id = 'tsk_01M4XENCR31NXDJQYDCCW2J9D2';
            await leftOpen(id, { task: 'In https://github.com/ada/site fix the failing bug.', state: 'queued', resumes: 2, repo: 'https://github.com/ada/site' });
            const boot = await t.ctx.engine.resumeInterrupted();
            assert.ok(boot.resumed.includes(id), JSON.stringify(boot));
            const row = await t.waitFor(id);
            assert.strictEqual(row.state, 'succeeded', `${row.error_code}: ${row.error_detail}`);
            assert.strictEqual(Number(row.resumes), 2, 'a follow that never ran is not one more interruption');
            assert.deepStrictEqual(startsOf().map((c) => c.body.idempotency_key), [id]);
        });

        await check('a coding step of the loop is not followed at boot: it ends with its Codes link, never "ask again"', async () => {
            const id = 'tsk_01M4XENCR31NXDJQYDCCW2J9D3';
            await leftOpen(id, { task: 'In https://github.com/ada/site fix the failing bug.', repo: 'https://github.com/ada/site', by: 'openvibe-runtime' });
            const boot = await t.ctx.engine.resumeInterrupted();
            assert.ok(!boot.resumed.includes(id) && !boot.failed.includes(id), JSON.stringify(boot));
            assert.ok(boot.linked.includes(id), JSON.stringify(boot));
            assert.strictEqual(startsOf().length, 0, 'nothing is sent to Codes');
            const row = await t.ctx.s.db.maybe('SELECT state, result FROM tasks WHERE id = $1', [id]);
            const result = typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
            assert.strictEqual(row.state, 'succeeded');
            assert.strictEqual(result.unfinished, true);
            assert.strictEqual(result.handoff.url, `https://openvibe.codes/run/tasks/${CODES_TASK}`);
        });

        // The task page's pill and the chat's card for one turn, as its owner (or as `as`) sees them.
        const pillOf = async (id, as = ada) => {
            const page = await t.get(`/tasks/${id}?view=details`, { as });
            assert.strictEqual(page.status, 200, `the task page of ${id} draws`);
            const m = /<span class="pill pill-([a-z_]+)">([^<]+)<\/span>/.exec(page.text);
            return { cls: m[1], text: m[2], page: page.text };
        };
        const cardOf = async (id, as = ada) => {
            const chat = await t.get(`/chat/${id}`, { as });
            assert.strictEqual(chat.status, 200, `the chat of ${id} draws`);
            const turn = chat.text.slice(chat.text.indexOf(`id="t-${id}"`) >= 0 ? chat.text.indexOf(`id="t-${id}"`) : 0);
            const m = /<div class="ovt-card is-\w+"><p><b>([^<]+)<\/b>/.exec(turn);
            return { title: m ? m[1] : null, page: chat.text };
        };

        await check('passive-truthful-status-matrix: every state of the yes has its own true label, never Done', async () => {
            const db = t.ctx.s.db;
            // Dummy fixtures, set straight in the tables: nothing is approved, declined or started through Actor here.
            const waiting = await ask();
            const queued = await ask();
            const queuedTask = 'tsk_01M4XENCR31NXDJQYDCCW2J9C1';
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at, agent, level)
                VALUES ($1, $2, 'In https://github.com/ada/site fix the failing bug.', 'balanced', 0, 1, 'queued', $3, 'codes', 'full')`, [queuedTask, owner, new Date().toISOString()]);
            await db.query("UPDATE actor_approvals SET state = 'approved', decided_at = $2, result_task_id = $3 WHERE id = $1", [queued.approval, new Date().toISOString(), queuedTask]);
            const gone = await ask();
            await db.query("UPDATE actor_approvals SET state = 'approved', decided_at = $2, result_task_id = $3 WHERE id = $1", [gone.approval, new Date().toISOString(), 'tsk_01M4XENCR31NXDJQYDCCW2J9C2']);
            const missing = await ask();
            await db.query('DELETE FROM actor_approvals WHERE id = $1', [missing.approval]);
            try {
                const want = {
                    [waiting.id]: ['needs_you', 'Waiting for your approval', 'Waiting for your approval.'],
                    [queued.id]: ['queued', 'Approved · waiting to start', 'Approved.'],
                    [first.id]: ['succeeded', 'Approved · coding task done', 'Approved.'],
                    [gone.id]: ['unknown', 'Approved · status unavailable', 'Approved.'],
                    [no.id]: ['declined', 'Declined · nothing ran', 'Declined.'],
                    [old.id]: ['expired', 'Expired · nothing ran', 'Expired.'],
                    [missing.id]: ['unknown', 'Approval status unavailable', 'Approval status unavailable.'],
                };
                const labels = [];
                for (const [id, [cls, text, title]] of Object.entries(want)) {
                    const pill = await pillOf(id);
                    assert.deepStrictEqual([pill.cls, pill.text], [cls, text], `the task page pill of ${id}`);
                    assert.notStrictEqual(pill.text, 'Done');
                    const card = await cardOf(id);
                    assert.strictEqual(card.title, title, `the chat card of ${id}`);
                    labels.push(pill.text);
                }
                assert.strictEqual(new Set(labels.filter((l) => !/unavailable/.test(l))).size, labels.filter((l) => !/unavailable/.test(l)).length, 'each known state has its own label');
                assert.match((await cardOf(queued.id)).page, /The coding task started, and it is waiting to start\./);
                assert.match((await cardOf(missing.id)).page, /href="\/me\/approvals"/, 'an unreadable status points to the approvals list');
                // A read that fails is the same: status unavailable, not the old answer and not Done.
                const get = approvals.get;
                approvals.get = async () => { throw new Error('approvals unreachable'); };
                try {
                    const pill = await pillOf(no.id);
                    assert.deepStrictEqual([pill.cls, pill.text], ['unknown', 'Approval status unavailable']);
                    const card = await cardOf(no.id);
                    assert.strictEqual(card.title, 'Approval status unavailable.');
                    assert.doesNotMatch(card.page, /Declined\./);
                } finally { approvals.get = get; }
            } finally {
                await db.query('DELETE FROM tasks WHERE id = $1', [queuedTask]);
            }
        });

        await check('owner-status-only: a reader the chat is shared with never learns where the owner\u2019s yes stands', async () => {
            // Static: every page that asks for the status names who is looking.
            const calls = [];
            const walk = (dir) => {
                for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                    const f = path.join(dir, e.name);
                    if (e.isDirectory()) walk(f);
                    else if (f.endsWith('.js')) {
                        const src = fs.readFileSync(f, 'utf8');
                        for (const m of src.matchAll(/\bfollowOf\(([^)]*)\)/g)) if (!/^\s*async function/.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index))) calls.push({ f, args: m[1] });
                    }
                }
            };
            walk(path.join(__dirname, '..', 'server'));
            assert.ok(calls.length >= 2, JSON.stringify(calls));
            for (const c of calls) assert.strictEqual(c.args.split(',').length, 3, `${c.f}: followOf(${c.args}) names the viewer`);
            // Unit: for anybody but the owner, nothing is read at all.
            const row = await t.ctx.s.db.maybe('SELECT * FROM tasks WHERE id = $1', [no.id]);
            const sealed = { ...t.ctx.s, db: new Proxy({}, { get: () => () => { throw new Error('read'); } }) };
            for (const viewer of [null, undefined, 'user:usr_01M4W5JBFEG3QG9ER8W1A2K0ZZ']) {
                assert.deepStrictEqual(await approvalFollow.followOf(sealed, row, viewer), { state: 'private' });
            }
            // The pages, as somebody the chats were shared with publicly.
            const bo = t.network.addUser('bo');
            for (const id of [no.id, first.id, old.id]) {
                await t.ctx.sharing.register(owner, id, 'public').catch(() => false);
                await t.ctx.sharing.shares.setAudience({ subject: { type: 'user', id: ada.subject } }, { service: 'actor', kind: 'run', id }, 'public');
                for (const as of [bo, null]) {
                    const pill = await pillOf(id, as);
                    assert.deepStrictEqual([pill.cls, pill.text], ['asked', 'Asked its owner'], `the shared task page of ${id}`);
                    const card = await cardOf(id, as);
                    assert.strictEqual(card.title, 'Asked its owner first.');
                    const turn = await t.get(`/chat/turn/${id}`, { as });
                    assert.strictEqual(turn.status, 200);
                    for (const text of [card.page, turn.text, pill.page]) {
                        assert.doesNotMatch(text, /Declined\.|Expired\.|Approved\.|Approved ·|Waiting for your approval|pill-succeeded">Done/);
                        assert.ok(!text.includes(`/chat/${startedId}`), 'the started task is not linked');
                    }
                }
            }
            // Its owner still sees it.
            assert.strictEqual((await cardOf(no.id)).title, 'Declined.');
        });

        await check('sidebar-metadata-unavailable: when the waiting turns cannot be read, the page still draws and says so', async () => {
            const waiting = await ask();
            const turns = approvalFollow.waitingTurns;
            approvalFollow.waitingTurns = async () => { throw new Error('approvals unreachable'); };
            try {
                const chat = await t.get(`/chat/${waiting.id}`, { as: ada });
                assert.strictEqual(chat.status, 200, 'the page draws');
                assert.match(chat.text, /Waiting for your approval\./, 'the turn itself still reads its own approval');
                const row = new RegExp(`href="/chat/${waiting.id}"[^]*?</a>`).exec(chat.text);
                assert.ok(row, 'the chat is in the sidebar');
                assert.match(row[0], /ovk-sidebar-m">Status unavailable</, 'its sidebar row says the status is unavailable');
                const settings = await t.get('/chat/settings', { as: ada });
                assert.strictEqual(settings.status, 200, 'every page with the sidebar draws');
            } finally { approvalFollow.waitingTurns = turns; }
            const chat = await t.get(`/chat/${waiting.id}`, { as: ada });
            assert.match(new RegExp(`href="/chat/${waiting.id}"[^]*?</a>`).exec(chat.text)[0], /is-needs/, 'readable again, it is marked as needing the person');
        });

        // Last: it stops this engine.
        await check('shutdown: both keep running on the machine; the boot follows one, and one past the resume cap keeps its link', async () => {
            // Before, the boot failed a task past the cap ("interrupted twice … Ask again") while the first coding task
            // still ran on the person's machine. A restart is not a Stop: past the cap it ends with its Codes link.
            const db = t.ctx.s.db;
            const ids = { kept: 'tsk_01M4XENCR31NXDJQYDCCW2J9E1', capped: 'tsk_01M4XENCR31NXDJQYDCCW2J9E2' };
            const codesId = { [ids.kept]: 'tsk_01M4XENCR31NXDJQYDCCW2J9F1', [ids.capped]: 'tsk_01M4XENCR31NXDJQYDCCW2J9F2' };
            const calls = [];
            const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
            const fetchImpl = async (url, init = {}) => {
                const u = new URL(url);
                const body = init.body ? JSON.parse(init.body) : null;
                calls.push({ method: init.method || 'GET', path: u.pathname, body });
                const id = body && codesId[body.idempotency_key];
                return reply({ task: { id: id || u.pathname.split('/')[4], state: 'running', url: `https://openvibe.codes/run/tasks/${id}` }, created: true });
            };
            let waiting = 0;
            let bothWait;
            const both = new Promise((ok) => { bothWait = ok; });
            const ended = [];
            // The machine works until Actor stops: each run waits on its own signal.
            const blocking = createCodes({ config, tokens: { authHeaders: async () => ({ Authorization: 'Bearer svc' }) }, fetchImpl, pollMs: 1,
                sleep: (ms, signal) => { if (++waiting === 2) bothWait(); return new Promise((ok) => signal.addEventListener('abort', ok, { once: true })); } });
            codesNow = { adapter: (args) => { const p = blocking.adapter(args); ended.push(p.catch(() => null)); return p; } };
            // capped: Actor restarted once already and the boot follows it again, now at the cap (2). kept: a new task.
            await leftOpen(ids.capped, { task: 'In https://github.com/ada/site fix the failing bug.', resumes: 1, repo: 'https://github.com/ada/site' });
            assert.ok((await t.ctx.engine.resumeInterrupted()).resumed.includes(ids.capped));
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at, agent, level)
                VALUES ($1, $2, 'In https://github.com/ada/site fix the failing bug.', 'balanced', 0, 1, 'queued', $3, 'codes', 'full')`, [ids.kept, owner, new Date().toISOString()]);
            t.ctx.engine.submit(ids.kept);
            // Both reach the machine and wait there; a run that ends first instead fails the check rather than hanging it.
            await Promise.race([both, ...Object.values(ids).map((id) => t.waitFor(id).then((row) => { throw new Error(`${id} ended ${row.state}: ${row.error_detail}`); }))]);
            await t.ctx.engine.stop();
            await Promise.all(ended);
            const cancelled = calls.filter((c) => c.path.endsWith('/cancel')).map((c) => c.path);
            assert.deepStrictEqual(cancelled, [], 'a restart stops nothing on the machine');
            const boot = await t.ctx.engine.resumeInterrupted();
            assert.ok(boot.resumed.includes(ids.kept), JSON.stringify(boot));
            assert.ok(boot.linked.includes(ids.capped) && !boot.failed.includes(ids.capped), JSON.stringify(boot));
            // Past the cap it is not followed again: it ends not finished, with the Codes task it still has.
            const capped = await t.ctx.s.db.maybe('SELECT state, result FROM tasks WHERE id = $1', [ids.capped]);
            const result = typeof capped.result === 'string' ? JSON.parse(capped.result) : capped.result;
            assert.strictEqual(capped.state, 'succeeded');
            assert.strictEqual(result.unfinished, true);
            assert.strictEqual(result.handoff.task_id, codesId[ids.capped]);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
