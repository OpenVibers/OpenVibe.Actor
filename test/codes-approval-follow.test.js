'use strict';
/**
 * Plan card 17 (AW-05): a coding task waiting for the person's yes says "Waiting for your approval", not Done, in the
 * chat, the sidebar and the task page; a page opened later (a reopened browser) says where that yes stands now and
 * links the task it started. Actor restarting is not a stop: the machine goes on, and the boot follows the same Codes
 * task again with the same task key, so Codes answers the task it has and nothing starts twice. A task Codes never
 * confirmed is not sent at boot.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const approvals = require('../server/agents/approvals');
const { createCodes } = require('../server/agents/codes');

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
        return reply(404, { code: 'not_found' });
    };
    return { byKey, calls, fetchImpl };
}

(async () => {
    await check('Actor restarting does not cancel the task on the machine; a real cancel still does', async () => {
        const config = { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 180_000, services: { codesUrl: 'http://codes.test' } };
        const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc' }) };
        for (const reason of ['shutdown', 'cancelled']) {
            const fake = fakeCodes();
            const ac = new AbortController();
            const codes = createCodes({ config, tokens, fetchImpl: fake.fetchImpl, pollMs: 1, sleep: async () => { ac.abort(reason); } });
            await assert.rejects(codes.adapter({ task: 'In https://github.com/ada/site fix the bug.', requester: 'user:usr_01M4W5JBFEG3QG9ER8W1A2K0RX', taskId: 'tsk_01M4XENCR31NXDJQYDCCW2J9AA', signal: ac.signal, emit: async () => {} }), /cancelled/);
            const cancels = fake.calls.filter((c) => c.path.endsWith('/cancel')).length;
            assert.strictEqual(cancels, reason === 'shutdown' ? 0 : 1, reason);
        }
    });

    const fake = fakeCodes();
    const config = { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 180_000, services: { codesUrl: 'http://codes.test' } };
    const codes = createCodes({ config, tokens: { authHeaders: async () => ({ Authorization: 'Bearer svc' }) }, fetchImpl: fake.fetchImpl, pollMs: 1, sleep: async () => {} });
    const t = await boot({
        env: { ACTOR_CODES_URL: 'http://127.0.0.1:9', ACTOR_UNIFIED_CODE_RUNS: '0' },
        adapters: {
            checkers: { openai: async () => ({ text: '{"ok":true,"reason":"reports the change"}', cost_usd: 0 }) },
            run: { codes: (args) => codes.adapter(args) },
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
            assert.strictEqual((await t.waitFor(started)).state, 'succeeded');
            const posts = fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks');
            assert.deepStrictEqual(posts.map((c) => c.body.idempotency_key), [started], 'the started task\u2019s id is the Codes task key');
            const chat = await t.get(`/chat/${first.id}`, { as: ada });
            assert.match(chat.text, /Approved\.<\/b> The coding task started, and it is done\./);
            assert.ok(chat.text.includes(`href="/chat/${started}"`), 'Follow it links the started task');
            assert.doesNotMatch(chat.text, /Waiting for your approval/);
        });

        await check('a declined or expired yes says nothing ran', async () => {
            const no = await ask();
            await t.get(`/me/approvals/${no.approval}`, { as: ada, form: { decision: 'decline' }, headers: SAME });
            assert.match((await t.get(`/chat/${no.id}`, { as: ada })).text, /Declined\.<\/b> Nothing ran\./);
            const old = await ask();
            await t.ctx.s.db.query('UPDATE actor_approvals SET expires_at = $2 WHERE id = $1', [old.approval, '2000-01-01T00:00:00.000Z']);
            assert.match((await t.get(`/chat/${old.id}`, { as: ada })).text, /Expired\.<\/b> Nothing ran\./);
            assert.strictEqual((await approvals.get(t.ctx.s, owner, old.approval)).state, 'expired');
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
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
