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
