'use strict';
/**
 * ADR-033: Actor's part of an account export (a person's tasks and their daily spend) and of an account deletion,
 * applied through the service's own /internal/events route with a stand-in Network. Real rows are made through the
 * service's store, the signed delivery is answered by openvibe-sdk/account-data, and the part only ever carries person
 * A's rows. A redelivery erases nothing twice, and the route refuses a bad signature and a forwarded request.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createNetworkSender, uncovered } = require('openvibe-sdk/account-data');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const taskStore = require('../server/tasks/store');
const personal = require('../server/agents/personal');
const bindings = require('../server/agents/channel-bindings');
const { TABLES, EXEMPT } = require('../server/identity/account-data');
const { testDb } = require('./helpers/db');

// Tables a person does not own. The brain's outcomes are counts keyed by task kind, tier, step kind and tool: no
// person column, no task text, so deletion has nothing to erase there and the export names no one.
const EXEMPT_OUTSIDE_SHARING = {
    account_data_events: 'the ledger of requests itself: which export and deletion Actor applied',
    actor_brain_outcomes: 'counts of outcomes by task kind, tier and tool: no person column and no task text',
    config_snapshots: 'D11 configuration revisions: created_by names the owner who changed a setting, not a person\'s account data',
};
const EXEMPT_ALL = { ...EXEMPT_OUTSIDE_SHARING, ...EXEMPT };

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const OLD = 'usr_01JZ0000000000000000000MRG';
const EXP = 'exp_01JZ0000000000000000000EXP';
const DEL = 'del_01JZ0000000000000000000DEX';
// Fixture secrets, built so they never look like a real key to a scanner.
const SECRET = `whsec_${'fixture'.repeat(6)}`;
const WRONG = `whsec_${'mismatch'.repeat(5)}`;

const exportEvent = { event_id: 'evt_01JZ0000000000000000000E01', event_type: 'network.account.export_requested', source: 'network', payload: { export_id: EXP, subject: A } };
const deleteEvent = { event_id: 'evt_01JZ0000000000000000000D01', event_type: 'network.account.deleted', source: 'network', payload: { deletion_id: DEL, subject: A, aliases: [OLD] } };
const bodyOf = (ev) => JSON.stringify({ event: ev, seq: 1 });

/** A stand-in for Network's internal routes: the token endpoint, the export part and the deletion confirmation. */
async function startNetworkStub({ partStatus = 201, confirmStatus = 201 } = {}) {
    const calls = [];
    const statusOf = (v) => (typeof v === 'function' ? v() : v);
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks);
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/oauth/token') return json(200, { access_token: 'tok_actor', token_type: 'Bearer', expires_in: 300, scope: 'openvibe.network' });
            calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw.toString() || 'null') });
            return json(req.url.includes('/parts') ? statusOf(partStatus) : statusOf(confirmStatus), {});
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

/**
 * Make a task and one of its events for one person, through the store the API writes with (server/tasks/store.js).
 * insertTask also writes the person's spend row for today and bumps the requester `*` row, so a spend row exists too.
 */
async function makeTask(t, subject, title) {
    const s = t.ctx.s;
    const id = s.newId('tsk');
    await taskStore.insertTask(s, { id, requester: `user:${subject}`, task: title, mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
    await taskStore.appendEvent(s, id, { kind: 'state', state: 'running' });
    return id;
}

/** One file a task made: a row in Actor's own artifact table (Actor v2, stage V2-4), owned by the person. */
async function makeArtifact(t, subject, taskId, name, content) {
    const s = t.ctx.s;
    await s.db.query(
        'INSERT INTO actor_artifacts (id, task_id, owner, name, mime, size, bytes, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7::bytea, $8)',
        [s.newId('art'), taskId, `user:${subject}`, name, 'text/markdown', Buffer.byteLength(content), Buffer.from(content, 'utf8'), s.iso()],
    );
}

/** One trace span of the task (Actor v2, stage V2-10): no person column, it goes with the task and is exported by join. */
async function makeSpan(t, taskId, name = 'search_web') {
    const s = t.ctx.s;
    await s.db.query(
        `INSERT INTO actor_spans (id, task_id, kind, name, tier, family, started_at, ms, cost_usd, tokens_in, tokens_out, ok, error_code, step)
         VALUES ($1, $2, 'tool', $3, NULL, NULL, $4, 12, 0.0004, 10, 2, true, NULL, 1)`,
        [s.newId('spn'), taskId, name, s.iso()],
    );
}

/** One Bench offer of the task (stage V2-10): the task text and answer, owned by the person. */
async function makeOffer(t, subject, taskId, text = 'A bench case') {
    const s = t.ctx.s;
    await s.db.query(
        "INSERT INTO actor_bench_offers (task_id, owner, text, answer, offered_at, status) VALUES ($1, $2, $3, $4, $5, 'offered')",
        [taskId, `user:${subject}`, text, 'A bench answer', s.iso()],
    );
}

/** One wait of the task (plan A2): what a task of theirs is waiting for. */
async function makeWait(t, subject, taskId, line = 'waiting for your Codes task on owner/repo to finish') {
    const s = t.ctx.s;
    const id = s.newId('wai');
    await s.db.query(
        "INSERT INTO actor_waits (id, task_id, requester, kind, until, filter, deadline_at, on_timeout, line, status, created_at, updated_at) VALUES ($1, $2, $3, 'event', $4::jsonb, $5::jsonb, $6, 'ask', $7, 'waiting', $8, $8)",
        [id, taskId, `user:${subject}`, JSON.stringify({ topic: 'codes.task.*' }), JSON.stringify({ 'payload.repo': 'owner/repo' }), s.iso(Date.now() + 3600000), line, s.iso()],
    );
    return id;
}

/** One skill installed on one of the person's agents (plan HO2): the install row the account carries. */
async function makeSkillInstall(t, subject, agentId) {
    const s = t.ctx.s;
    const listing = await s.db.maybe("SELECT id, skill FROM actor_skill_listings WHERE slug = 'research-brief' LIMIT 1");
    if (!listing) throw new Error('the registry has no research-brief listing');
    const id = s.newId('ski');
    await s.db.query('INSERT INTO actor_skill_installs (id, owner, agent_id, listing_id, skill, version, installed_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)',
        [id, `user:${subject}`, agentId, listing.id, JSON.stringify(listing.skill), '1.0.0', s.iso()]);
    return id;
}

(async () => {
    // One database for the file's guards, one for the export, one for the deletion: the export and the deletion
    // count rows, so they each start from an empty database of their own.
    let guardDb = null;
    let exportDb = null;
    let deletionDb = null;
    await check('every table that names a person is covered or exempted with a reason', async () => {
        guardDb = await testDb();
        const missing = await uncovered(guardDb.db, { tables: TABLES, exempt: EXEMPT_ALL });
        assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
    });

    await check('the brain outcomes table is counts only: the account-data guard has nothing of a person to find', async () => {
        const cols = await guardDb.db.many("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'actor_brain_outcomes'");
        assert.deepStrictEqual(cols.map((c) => c.column_name).sort(), ['failures', 'id', 'step_kind', 'successes', 'task_kind', 'tier', 'tool', 'updated_at']);
        assert.deepStrictEqual(await uncovered(guardDb.db, { tables: TABLES, exempt: EXEMPT_ALL }), [], 'no table with a person column is uncovered');
    });

    await check('an export part carries only the person\'s tasks and daily spend, and no secret', async () => {
        const stub = await startNetworkStub();
        const sender = createNetworkSender({ networkInternalUrl: stub.url, clientId: 'actor', clientSecret: 'actor-secret' });
        exportDb = await testDb();
        const t = await boot({ env: { ACTOR_EVENTS_SECRET: SECRET }, accountSend: sender, db: exportDb.db });
        try {
            const aTask = await makeTask(t, A, 'person-a');
            const bTask = await makeTask(t, B, 'person-b');
            await makeArtifact(t, A, aTask, 'notes.md', 'A private notes');
            await makeArtifact(t, B, bTask, 'other.md', 'B private notes');
            await makeSpan(t, aTask, 'search_web');
            await makeSpan(t, bTask, 'read_page');
            await makeWait(t, A, aTask, 'waiting for your Codes task on owner/repo to finish');
            await makeOffer(t, A, aTask, 'A bench case');
            await makeOffer(t, B, bTask, 'B bench case');
            const ownAgent = (await personal.create(t.ctx.s, t.config, `user:${A}`, { name: 'A helper', instructions: 'Help A.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await personal.addMemory(t.ctx.s, `user:${A}`, ownAgent.id, 'A private note.');
            const otherAgent = (await personal.create(t.ctx.s, t.config, `user:${B}`, { name: 'B helper', instructions: 'Help B.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await personal.addMemory(t.ctx.s, `user:${B}`, otherAgent.id, 'B private note.');
            await bindings.ensure(t.ctx.s, { kind: 'telegram', accountId: '1001', owner: `user:${A}`, label: '@person-a', agentId: ownAgent.id });
            await bindings.ensure(t.ctx.s, { kind: 'telegram', accountId: '1002', owner: `user:${B}`, label: '@person-b', agentId: otherAgent.id });
            // A skill each of them installed on their own agent (plan HO2): the install is the person's own row.
            await makeSkillInstall(t, A, ownAgent.id);
            await makeSkillInstall(t, B, otherAgent.id);

            const res = await t.get('/internal/events', { method: 'POST', body: bodyOf(exportEvent), headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(bodyOf(exportEvent), SECRET) } });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.json().outcome, 'exported');

            const part = stub.calls.find((c) => c.url === `/internal/account-exports/${EXP}/parts`);
            assert.ok(part, 'the part was pushed to Network');
            assert.strictEqual(part.auth, 'Bearer tok_actor', 'with this service\'s own token');
            assert.strictEqual(part.body.subject, A);
            assert.deepStrictEqual(part.body.files.map((f) => f.name).sort(), ['agent-memory.json', 'agents.json', 'artifacts-content.json', 'artifacts.json', 'bench-offers.json', 'channel-bindings.json', 'skill-installs.json', 'spans.json', 'spend.json', 'tasks.json', 'waits.json']);
            const channels = part.body.files.find((f) => f.name === 'channel-bindings.json').content;
            assert.strictEqual(channels.length, 1, 'only A\'s channel account');
            assert.strictEqual(channels[0].agent_id, ownAgent.id);
            assert.strictEqual(channels[0].label, '@person-a');
            const installs = part.body.files.find((f) => f.name === 'skill-installs.json').content;
            assert.strictEqual(installs.length, 1, 'only A\'s skill install');
            assert.strictEqual(installs[0].owner, `user:${A}`);
            assert.strictEqual(installs[0].version, '1.0.0');
            assert.ok(installs[0].skill && installs[0].skill.skill === 'actor.skill@1', 'the document as it was installed');
            const waits = part.body.files.find((f) => f.name === 'waits.json').content;
            assert.strictEqual(waits.length, 1, 'only the wait of A');
            assert.strictEqual(waits[0].requester, `user:${A}`);
            assert.strictEqual(waits[0].line, 'waiting for your Codes task on owner/repo to finish');
            assert.strictEqual(waits[0].task_id, aTask);
            const artifacts = part.body.files.find((f) => f.name === 'artifacts.json').content;
            assert.strictEqual(artifacts.length, 1, 'only A\'s artifact row');
            assert.strictEqual(artifacts[0].name, 'notes.md');
            assert.strictEqual(artifacts[0].owner, `user:${A}`);
            assert.strictEqual(artifacts[0].bytes, undefined, 'the bytes travel in their own part, not in the row');
            const content = part.body.files.find((f) => f.name === 'artifacts-content.json').content;
            assert.strictEqual(content.length, 1, 'only A\'s file content');
            assert.strictEqual(Buffer.from(content[0].content_base64, 'base64').toString('utf8'), 'A private notes');
            const spans = part.body.files.find((f) => f.name === 'spans.json').content;
            assert.strictEqual(spans.length, 1, 'only A\'s span');
            assert.strictEqual(spans[0].task_id, aTask);
            assert.strictEqual(spans[0].name, 'search_web');
            assert.strictEqual(spans[0].ms, 12);
            assert.strictEqual(Number(spans[0].cost_usd), 0.0004);
            const offers = part.body.files.find((f) => f.name === 'bench-offers.json').content;
            assert.strictEqual(offers.length, 1, 'only A\'s offer');
            assert.strictEqual(offers[0].owner, `user:${A}`);
            assert.strictEqual(offers[0].text, 'A bench case');
            assert.strictEqual(part.body.files.find((f) => f.name === 'agents.json').content[0].name, 'A helper');
            const memRow = part.body.files.find((f) => f.name === 'agent-memory.json').content[0];
            assert.strictEqual(memRow.text, 'A private note.');
            assert.strictEqual(memRow.kind, 'fact');
            assert.strictEqual(memRow.status, 'active');
            assert.strictEqual(memRow.origin, 'person', 'the export carries the table column');
            const tasks = part.body.files.find((f) => f.name === 'tasks.json').content;
            assert.strictEqual(tasks.length, 1);
            assert.strictEqual(tasks[0].task, 'person-a');
            const spend = part.body.files.find((f) => f.name === 'spend.json').content;
            assert.strictEqual(spend.length, 1, 'only A\'s spend row, not B\'s and not the `*` row');
            assert.strictEqual(spend[0].requester, `user:${A}`);
            assert.ok(!JSON.stringify(part.body).includes('person-b'), 'nobody else\'s rows');
            assert.ok(!JSON.stringify(part.body).includes(B), 'not B\'s requester either');
            assert.ok(!JSON.stringify(part.body).includes('"*"'), 'not the operator\'s `*` spend row');
            assert.ok(!/\b(?:token|secret|password)\b/i.test(JSON.stringify(part.body)), 'no secret is exported (tokens_in/tokens_out are counts)');
        } finally { await t.close(); await stub.close(); }
    });

    await check('a deletion erases the person\'s tasks, their events (cascade) and spend once, keeps someone else and the `*` row, and confirms with counts', async () => {
        const stub = await startNetworkStub();
        const sender = createNetworkSender({ networkInternalUrl: stub.url, clientId: 'actor', clientSecret: 'actor-secret' });
        deletionDb = await testDb();
        const t = await boot({ env: { ACTOR_EVENTS_SECRET: SECRET }, accountSend: sender, db: deletionDb.db });
        try {
            const aTask = await makeTask(t, A, 'person-a');
            const bTask = await makeTask(t, B, 'person-b');
            await taskStore.updateTask(t.ctx.s, aTask, { report_due_at: t.ctx.s.iso() });
            await taskStore.updateTask(t.ctx.s, bTask, { report_due_at: t.ctx.s.iso() });
            await taskStore.recordReportCopy(t.ctx.s, aTask, 'public');
            await makeArtifact(t, A, aTask, 'notes.md', 'A private notes');
            await makeArtifact(t, B, bTask, 'other.md', 'B private notes');
            await makeSpan(t, aTask);
            await makeSpan(t, bTask);
            await makeOffer(t, A, aTask);
            await makeOffer(t, B, bTask, 'B bench case');
            await makeWait(t, A, aTask);
            const agent = (await personal.create(t.ctx.s, t.config, `user:${A}`, { name: 'Erase me', instructions: 'Help A.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await personal.addMemory(t.ctx.s, `user:${A}`, agent.id, 'Erase this.');
            await makeSkillInstall(t, A, agent.id);
            const otherAgent = (await personal.create(t.ctx.s, t.config, `user:${B}`, { name: 'B keeps theirs', instructions: 'Help B.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await makeSkillInstall(t, B, otherAgent.id);
            await bindings.ensure(t.ctx.s, { kind: 'telegram', accountId: '2001', owner: `user:${A}`, label: '@erase-me', agentId: agent.id });
            await bindings.ensure(t.ctx.s, { kind: 'telegram', accountId: '2002', owner: `user:${B}`, label: '@keep-me', agentId: otherAgent.id });
            const db = t.ctx.s.db;
            const count = async (sql, args = []) => await db.value(sql, args);

            const res = await t.get('/internal/events', { method: 'POST', body: bodyOf(deleteEvent), headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(bodyOf(deleteEvent), SECRET) } });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.json().outcome, 'erased');
            assert.equal(await count('SELECT count(*)::int FROM tasks WHERE id = $1 AND report_due_at IS NOT NULL', [bTask]), 1, 'another person keeps their pending report');
            assert.equal(await count('SELECT count(*)::int FROM report_copies WHERE task_id = $1', [aTask]), 1, 'a copy Report may hold outlives the erasure, so it can be withdrawn');
            assert.strictEqual(await count('SELECT count(*)::int FROM tasks WHERE requester = $1', [`user:${A}`]), 0, 'the person\'s tasks are gone');
            assert.strictEqual(await count('SELECT count(*)::int FROM task_events WHERE task_id = $1', [aTask]), 0, 'their events went with them (cascade)');
            assert.strictEqual(await count('SELECT count(*)::int FROM spend_daily WHERE requester = $1', [`user:${A}`]), 0, 'their spend rows are gone');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_agents WHERE owner = $1', [`user:${A}`]), 0);
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_agent_memory WHERE owner = $1', [`user:${A}`]), 0);
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_artifacts WHERE owner = $1', [`user:${A}`]), 0, 'their files are gone');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_artifacts WHERE owner = $1', [`user:${B}`]), 1, 'someone else\'s file stays');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_spans WHERE task_id = $1', [aTask]), 0, 'their spans went with the task (cascade)');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_spans WHERE task_id = $1', [bTask]), 1, 'someone else\'s spans stay');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_bench_offers WHERE owner = $1', [`user:${A}`]), 0, 'their offer is gone');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_bench_offers WHERE owner = $1', [`user:${B}`]), 1, 'someone else\'s offer stays');
            assert.strictEqual(await count('SELECT count(*)::int FROM tasks WHERE requester = $1', [`user:${B}`]), 1, 'someone else\'s task stays');
            assert.strictEqual(await count('SELECT count(*)::int FROM spend_daily WHERE requester = $1', [`user:${B}`]), 1, 'someone else\'s spend stays');
            assert.strictEqual(await count("SELECT count(*)::int FROM spend_daily WHERE requester = '*'"), 1, 'the operator\'s `*` ceiling row is kept');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_skill_installs WHERE owner = $1', [`user:${A}`]), 0, 'their skill install is gone');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_skill_installs WHERE owner = $1', [`user:${B}`]), 1, 'someone else\'s skill install stays');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_channel_bindings WHERE owner = $1', [`user:${A}`]), 0, 'their channel account is gone');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_channel_bindings WHERE owner = $1', [`user:${B}`]), 1, 'someone else\'s channel account stays');
            assert.strictEqual(await count('SELECT count(*)::int FROM actor_skill_listings WHERE publisher_subject = $1', [A]), 0, 'a listing they published is gone');

            const confirmation = stub.calls.find((c) => c.url === `/internal/account-deletions/${DEL}/confirmations`);
            assert.ok(confirmation, 'the confirmation was sent');
            assert.deepStrictEqual(confirmation.body.erased, { actor_bench_offers: 1, actor_artifacts: 1, tasks: 1, spend_daily: 1, actor_agent_memory: 1, actor_agents: 1, actor_waits: 1, actor_skill_installs: 1, actor_channel_bindings: 1 });
            assert.deepStrictEqual(confirmation.body.retained, {});
            assert.ok(!Number.isNaN(Date.parse(confirmation.body.completed_at)));

            // A redelivery must not erase again: rows written after the deletion stay.
            await makeTask(t, A, 'written-later');
            const again = await t.get('/internal/events', { method: 'POST', body: bodyOf(deleteEvent), headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(bodyOf(deleteEvent), SECRET) } });
            assert.strictEqual(again.status, 200);
            assert.strictEqual(again.json().outcome, 'unchanged');
            assert.strictEqual(await count('SELECT count(*)::int FROM tasks WHERE requester = $1', [`user:${A}`]), 1, 'nothing was erased twice');
        } finally { await t.close(); await stub.close(); }
    });

    await check('the internal route refuses a bad signature (401) and a forwarded request (403)', async () => {
        const stub = await startNetworkStub();
        const sender = createNetworkSender({ networkInternalUrl: stub.url, clientId: 'actor', clientSecret: 'actor-secret' });
        const t = await boot({ env: { ACTOR_EVENTS_SECRET: SECRET }, accountSend: sender, db: deletionDb.db });
        try {
            const bad = await t.get('/internal/events', { method: 'POST', body: bodyOf(exportEvent), headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(bodyOf(exportEvent), WRONG) } });
            assert.strictEqual(bad.status, 401);

            const forwarded = await t.get('/internal/events', { method: 'POST', body: bodyOf(exportEvent), headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9', ...signDeliveryHeaders(bodyOf(exportEvent), SECRET) } });
            assert.strictEqual(forwarded.status, 403);
        } finally { await t.close(); await stub.close(); }
    });

    await Promise.all([guardDb, exportDb, deletionDb].filter(Boolean).map((x) => x.close()));
    done();
})();
