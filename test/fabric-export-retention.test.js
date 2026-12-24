'use strict';

// Exercise real migrations, both ledger copies and the actual account-data export/Events handler.
// No full web app, provider, task execution or outbound communication is needed.
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { createTestDb } = require('openvibe-sdk/testing');
const { createFabric } = require('../server/fabric/service');
const accountData = require('../server/identity/account-data');

const alice = 'usr_01JZ0000000000000000000AAA', bob = 'usr_01JZ0000000000000000000BBB';
const agent = 'agt_01JZ0000000000000000000AAA', other = 'agt_01JZ0000000000000000000BBB';
const now = Date.now();
const iso = (days = 0) => new Date(now - days * 86400000).toISOString();

test('direct and delivered account exports prune 30-day Fabric read copies without a timer', async () => {
    const fixture = await createTestDb({ migrations: path.join(__dirname, '..', 'migrations'), service: 'actor',
        store: process.env.ACTOR_TEST_STORE || 'pglite', max: 2 });
    try {
        const { db } = fixture;
        const fabric = createFabric({ s: { db, now: () => now, iso: () => iso() }, enabled: true });
        const exporter = accountData.create({ db });
        const init = async (id, subject) => {
            const owner = 'user:' + subject;
            await db.query("INSERT INTO actor_agents (id, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at) VALUES ($1,$2,'Fixture','Keep labels tidy','balanced',1,1,'off','active',$3,$3)", [id, owner, iso()]);
            await fabric.command(owner, id, 'configure', { sources: {} });
        };
        await init(agent, alice);
        await init(other, bob);
        const seed = async (id, subject, tag) => {
            const rows = [{ id: 'read_50', seq: 50, at: iso(31), ticket_id: tag + '_aged', trigger_ids: ['label_old'] },
                { id: 'read_51', seq: 51, at: iso(29), ticket_id: tag + '_recent', trigger_ids: ['label_recent'] }];
            await db.query("UPDATE actor_work_fabric SET state = state || jsonb_build_object('reads', $2::jsonb, 'read_seq', 51) WHERE agent_id = $1",
                [id, JSON.stringify(rows)]);
            await db.query('DELETE FROM actor_fabric_reads WHERE agent_id = $1', [id]);
            for (const r of rows) await db.query('INSERT INTO actor_fabric_reads (id, agent_id, owner, seq, ticket_id, trigger_ids, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                [r.id, id, 'user:' + subject, r.seq, r.ticket_id, r.trigger_ids, r.at]);
        };
        await seed(agent, alice, 'alice');
        await seed(other, bob, 'bob');
        const data = (part, name) => part.files.find(f => f.name === name)?.content || [];
        const ledger = async (id) => (await db.many('SELECT ticket_id FROM actor_fabric_reads WHERE agent_id = $1 ORDER BY seq', [id])).map(r => r.ticket_id);
        const snapshot = async (id) => (await db.one('SELECT state FROM actor_work_fabric WHERE agent_id = $1', [id])).state.reads.map(r => r.ticket_id);
        const assertClean = part => {
            assert.deepEqual(data(part, 'work-fabric.json').map(row => row.agent_id), [agent]);
            assert.deepEqual(data(part, 'work-fabric.json')[0].state.reads.map(r => r.ticket_id), ['alice_recent']);
            assert.deepEqual(data(part, 'work-fabric-reads.json').map(r => r.ticket_id), ['alice_recent']);
        };
        // No Fabric operation runs between either seed and its export; the exporter does not depend on the switch.
        const direct = await exporter.exportPart(alice);
        assertClean(direct);
        assert.deepEqual(await snapshot(agent), ['alice_recent']);
        assert.deepEqual(await ledger(agent), ['alice_recent']);
        assert.deepEqual(await snapshot(other), ['bob_aged', 'bob_recent']);
        assert.deepEqual(await ledger(other), ['bob_aged', 'bob_recent']);
        await seed(agent, alice, 'alice');
        const out = await exporter.apply({ source: 'network', event_type: 'network.account.export_requested',
            payload: { subject: alice, export_id: 'exp_01JZ0000000000000000000AAA' } },
        { send: async (where, part) => { assert.match(where, /\/parts$/); assertClean(part); return { ok: true }; } });
        assert.equal(out, 'exported');
        assert.deepEqual(await ledger(agent), ['alice_recent']);
        await seed(agent, alice, 'alice');
        assert.deepEqual((await fabric.snapshot('user:' + alice, agent)).state.reads.map(r => r.ticket_id), ['alice_recent']);
        await seed(agent, alice, 'alice');
        // Capture the stale response, then let the real pruner win before snapshot() runs its own prune.
        let concurrent = false;
        const interleaved = Object.create(db);
        interleaved.maybe = async (sql, args) => {
            const row = await db.maybe(sql, args);
            if (!concurrent && sql.startsWith('SELECT f.state, f.revision')) {
                concurrent = true;
                assert.deepEqual(row.state.reads.map(r => r.ticket_id), ['alice_aged', 'alice_recent']);
                assert.equal(await fabric.expireReads('user:' + alice, agent), true);
            }
            return row;
        };
        const mounted = createFabric({ s: { db: interleaved, now: () => now, iso: () => iso() }, enabled: true });
        assert.deepEqual((await mounted.snapshot('user:' + alice, agent)).state.reads.map(r => r.ticket_id), ['alice_recent']);
        assert.equal(concurrent, true, 'the stale copy was captured before concurrent pruning');
        assert.deepEqual(await snapshot(agent), ['alice_recent']);
        assert.deepEqual(await ledger(agent), ['alice_recent']);
        assert.deepEqual(await snapshot(other), ['bob_aged', 'bob_recent']);
        assert.deepEqual(await ledger(other), ['bob_aged', 'bob_recent']);
        await seed(agent, alice, 'alice');
        assert.deepEqual((await fabric.readAccounting('user:' + alice, agent)).tickets.map(t => t.ticket_id), ['alice_recent']);
        assert.deepEqual(await snapshot(agent), ['alice_recent']);
        assert.deepEqual(await ledger(agent), ['alice_recent']);
    } finally { await fixture.close(); }
});

test('a Fabric read ledger cut at the export row limit is named in the part truncated list', async () => {
    const fixture = await createTestDb({ migrations: path.join(__dirname, '..', 'migrations'), service: 'actor',
        store: process.env.ACTOR_TEST_STORE || 'pglite', max: 2 });
    try {
        const { db } = fixture;
        const owner = 'user:' + alice;
        const fabric = createFabric({ s: { db, now: () => now, iso: () => iso() }, enabled: true });
        await db.query("INSERT INTO actor_agents (id, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at) VALUES ($1,$2,'Fixture','Keep labels tidy','balanced',1,1,'off','active',$3,$3)", [agent, owner, iso()]);
        await fabric.command(owner, agent, 'configure', { sources: {} });
        for (const [i, days] of [[1, 3], [2, 2], [3, 1]]) {
            await db.query('INSERT INTO actor_fabric_reads (id, agent_id, owner, seq, ticket_id, trigger_ids, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                ['read_' + i, agent, owner, i, 'tk_' + i, ['label_' + i], iso(days)]);
        }
        const { createAccountData } = require('openvibe-sdk/account-data');
        const exporter = (rowLimit) => createAccountData({ db, service: 'actor', tables: accountData.TABLES, extraExport: accountData.exportExtra, rowLimit, log: { warn() {}, error() {}, info() {} } });
        const cut = await exporter(2).exportPart(alice);
        assert.deepEqual(cut.files.find(f => f.name === 'work-fabric-reads.json').content.map(r => r.id), ['read_3', 'read_2'], 'the newest rows, up to the limit');
        assert.ok(cut.truncated.includes('work-fabric-reads.json'), 'the cut read ledger is named as cut');
        assert.ok(!cut.truncated.includes('work-fabric.json'), 'one snapshot is complete');
        assert.ok(!cut.files.some(f => f.name === 'work-fabric-export-limits.json'), 'no side file instead of the marker');
        const whole = await exporter(3).exportPart(alice);
        assert.equal(whole.files.find(f => f.name === 'work-fabric-reads.json').content.length, 3);
        assert.ok(!whole.truncated.includes('work-fabric-reads.json'), 'exactly the limit is complete');
    } finally { await fixture.close(); }
});

test('the other cut extra files (spans, checkpoints, file contents) are named in the part truncated list', async () => {
    const fixture = await createTestDb({ migrations: path.join(__dirname, '..', 'migrations'), service: 'actor',
        store: process.env.ACTOR_TEST_STORE || 'pglite', max: 2 });
    try {
        const { db } = fixture;
        const { createAccountData } = require('openvibe-sdk/account-data');
        const exporter = (rowLimit) => createAccountData({ db, service: 'actor', tables: accountData.TABLES, extraExport: accountData.exportExtra, rowLimit, log: { warn() {}, error() {}, info() {} } });
        const file = (part, name) => part.files.find(f => f.name === name);
        await db.query("INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at) VALUES ('tsk_a', $1, 'x', 'balanced', 1, 1, 'done', $2), ('tsk_b', 'user:' || $3, 'x', 'balanced', 1, 1, 'done', $2)",
            ['user:' + alice, iso(), bob]);
        for (const i of [1, 2, 3]) {
            await db.query("INSERT INTO actor_spans (id, task_id, kind, name, started_at) VALUES ($1, 'tsk_a', 'model', 'm', $2)", ['spn_' + i, iso(4 - i)]);
            await db.query("INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ('tsk_a', $1, $2, 'sealed')", [i, iso(4 - i)]);
        }
        // Somebody else's rows never count toward Alice's limit.
        await db.query("INSERT INTO actor_spans (id, task_id, kind, name, started_at) VALUES ('spn_b', 'tsk_b', 'model', 'm', $1)", [iso()]);
        await db.query("INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ('tsk_b', 1, $1, 'sealed')", [iso()]);
        const cut = await exporter(2).exportPart(alice);
        assert.deepEqual(file(cut, 'spans.json').content.map(r => r.id), ['spn_3', 'spn_2'], 'the newest spans, up to the limit');
        assert.deepEqual(file(cut, 'checkpoints.json').content.map(r => r.step), [3, 2], 'the newest checkpoints, up to the limit');
        assert.ok(cut.truncated.includes('spans.json'), 'the cut spans are named as cut');
        assert.ok(cut.truncated.includes('checkpoints.json'), 'the cut checkpoints are named as cut');
        const whole = await exporter(3).exportPart(alice);
        assert.equal(file(whole, 'spans.json').content.length, 3);
        assert.equal(file(whole, 'checkpoints.json').content.length, 3);
        assert.ok(!whole.truncated.includes('spans.json') && !whole.truncated.includes('checkpoints.json'), 'exactly the limit is complete');

        // File contents share a 4 MiB base64 budget: one that does not fit is left out, and the file says so.
        const put = (id, bytes, days) => db.query("INSERT INTO actor_artifacts (id, task_id, owner, name, mime, size, bytes, created_at) VALUES ($1, 'tsk_a', $2, $1, 'application/octet-stream', $3, $4, $5)",
            [id, 'user:' + alice, bytes.length, bytes, iso(days)]);
        await put('art_small', Buffer.from('hello'), 2);
        const fits = await exporter(5000).exportPart(alice);
        assert.deepEqual(file(fits, 'artifacts-content.json').content.map(a => a.id), ['art_small']);
        assert.ok(!fits.truncated.includes('artifacts-content.json'), 'every file fitted: complete');
        await put('art_big', Buffer.alloc(3.5 * 1024 * 1024, 1), 1);
        const over = await exporter(5000).exportPart(alice);
        assert.deepEqual(file(over, 'artifacts-content.json').content.map(a => a.id), ['art_small'], 'the file that did not fit is left out');
        assert.ok(over.truncated.includes('artifacts-content.json'), 'a left-out file content is named as cut');
        await db.query("DELETE FROM actor_artifacts WHERE id = 'art_small'");
        const none = await exporter(5000).exportPart(alice);
        assert.deepEqual(file(none, 'artifacts-content.json')?.content, [], 'nothing fitted: an empty file to name');
        assert.ok(none.truncated.includes('artifacts-content.json'), 'nothing fitted is still cut, not "no files"');
    } finally { await fixture.close(); }
});
