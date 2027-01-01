'use strict';
/**
 * Plan 377: time waits on openvibe-sdk/events createPgWaits (ACTOR_WAITS_SDK=1, off by default).
 *
 * With the switch on, a time wait is held by the SDK too, and the SDK decides once how it ends: Wake now, Stop
 * waiting or the deadline. Asked twice at once it still ends once; asked after the deadline it ends as the deadline
 * says; a wait made before the switch keeps its old path; the day's own writes go through the SDK; the table is the
 * SDK's own schema, exported, erased and pruned.
 */
const assert = require('assert');
const { waitsSchema } = require('openvibe-sdk/events');
const { createDb } = require('openvibe-sdk/db');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { testDb } = require('./helpers/db');
const { createStore, MIGRATIONS } = require('../server/db');
const { createWaits } = require('../server/waits');
const { TABLES } = require('../server/identity/account-data');
const sdkWaits = require('../server/waits/sdk');
const approvals = require('../server/agents/approvals');
const device = require('../server/runtime/tools/_device');

const A = 'user:usr_01JZ0000000000000000000AAA';
const quiet = { warn() {}, log() {}, error() {} };

(async () => {
    const d = await testDb();
    let clock = Date.parse('2026-12-23T10:00:00Z');
    const s = createStore(d.db, { now: () => clock });
    const calls = [];
    const engine = {
        resumeWithEvent: async (taskId, p) => { calls.push({ taskId, how: 'event', notice: p.notice, event: p.event }); },
        resumeWithNotice: async (taskId, notice) => { calls.push({ taskId, how: 'notice', notice }); },
        failTask: async (taskId, code) => { calls.push({ taskId, how: 'fail', code }); },
        notifyWaitTimeout: async (w) => { calls.push({ taskId: w.task_id, how: 'told' }); },
    };
    const limits = { perPerson: 10, perTask: 3, perTaskLifetime: 20, deadlineMs: 6 * 3600_000, filterClauses: 4 };
    const make = (sdk) => createWaits({ s, config: { waits: { ...limits, ...(sdk ? { sdk: true } : {}) } }, log: quiet, now: () => clock, engine, events: null });
    const on = make(true);
    const off = make(false);
    let n = 0;
    const mkTask = async () => {
        n += 1;
        const id = `tsk_01JZ00000000000000000S${String(n).padStart(4, '0')}`;
        await s.db.query("INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at) VALUES ($1, $2, 'wait', 'balanced', 1, 1, 'running', $3)", [id, A, new Date(clock).toISOString()]);
        return id;
    };
    const timeWait = async (waits, onTimeout = 'ask', seconds = 600) => waits.create({ taskId: await mkTask(), requester: A, source: 'time', seconds, onTimeout, line: 'waiting ten minutes' });
    const held = (id) => s.db.maybe('SELECT * FROM actor_sdk_waits WHERE id = $1', [id]);
    const actor = (id) => s.db.maybe('SELECT * FROM actor_waits WHERE id = $1', [id]);
    const callsFor = (taskId) => calls.filter((c) => c.taskId === taskId);

    const ok = async (name, fn) => {
        try { await fn(); process.stdout.write('  ok ' + name + '\n'); } catch (e) { process.stdout.write('  FAIL ' + name + '\n    ' + (e.stack || String(e)).split('\n').slice(0, 6).join('\n    ') + '\n'); process.exitCode = 1; }
    };

    await ok('the table is the SDK\'s own schema, column for column and index for index', async () => {
        // Making the probe table is DDL, which only the schema owner may run: on PostgreSQL the app is a DML-only role
        // (as in production) and the owner is on the direct connection. PGlite has one role. Every run on the shared
        // database has its own actor_sdk_waits, so the catalogue is read for this run's schema only.
        const owned = d.directUrl ? createDb({ url: d.directUrl, service: 'actor-test-owner', max: 1 }) : null;
        const ddl = owned || s.db;
        try {
            await ddl.query(waitsSchema('probe_sdk_waits'));
            const cols = (t) => ddl.many(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`, [t]);
            assert.deepStrictEqual(await cols('actor_sdk_waits'), await cols('probe_sdk_waits'));
            const idx = async (t) => (await ddl.many('SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1', [t]))
                .map((r) => r.indexdef.split(t).join('T')).sort();
            assert.deepStrictEqual(await idx('actor_sdk_waits'), await idx('probe_sdk_waits'));
        } finally {
            await ddl.query('DROP TABLE IF EXISTS probe_sdk_waits');
            if (owned) await owned.close();
        }
    });

    await ok('off by default: a time wait is only Actor\'s, as before', async () => {
        const w = await timeWait(off);
        assert.strictEqual(await held(w.id), null);
        assert.strictEqual((await actor(w.id)).status, 'waiting');
    });

    await ok('on: a time wait is held by the SDK under the same id, for the person and the task', async () => {
        const w = await timeWait(on);
        const h = await held(w.id);
        assert.ok(h, 'the SDK holds it');
        assert.strictEqual(h.owner, A);
        assert.strictEqual(h.ref, w.task_id);
        assert.strictEqual(h.kind, 'time');
        assert.strictEqual(h.status, 'waiting');
        assert.strictEqual(Number(h.deadline_ms), Date.parse(w.deadline_at));
    });

    await ok('on: an event wait stays Actor\'s for now', async () => {
        const w = await on.create({ taskId: await mkTask(), requester: A, source: 'codes', target: 'OpenVibers/OpenVibe.Actor', seconds: 600 });
        assert.strictEqual(await held(w.id), null);
    });

    await ok('Wake now twice at once ends the wait once and resumes the task once', async () => {
        const w = await timeWait(on);
        const [a, b] = await Promise.all([on.wakeByPerson(w.id), make(true).wakeByPerson(w.id)]);
        assert.strictEqual([a, b].filter(Boolean).length, 1, 'one of the two woke it');
        assert.strictEqual((await held(w.id)).status, 'woken');
        assert.strictEqual(JSON.parse(JSON.stringify((await held(w.id)).woken_by)).by, 'person');
        assert.strictEqual((await actor(w.id)).status, 'woken', 'the Actor row is kept in step');
        assert.deepStrictEqual(callsFor(w.task_id).map((c) => c.how), ['event']);
    });

    await ok('Stop waiting ends it cancelled in both, and the task carries on without it', async () => {
        const w = await timeWait(on);
        const row = await on.cancel(w.id);
        assert.strictEqual(row.status, 'cancelled');
        assert.strictEqual((await held(w.id)).status, 'cancelled');
        assert.strictEqual((await actor(w.id)).status, 'cancelled');
        assert.strictEqual(await on.wakeByPerson(w.id), null, 'a stopped wait does not wake');
        assert.deepStrictEqual(callsFor(w.task_id).map((c) => c.how), ['notice']);
    });

    await ok('Wake now after the deadline (before the sweep ran) ends it as the deadline: on_timeout fail fails the task', async () => {
        const w = await timeWait(on, 'fail');
        clock += 601_000;
        assert.strictEqual(await on.wakeByPerson(w.id), null, 'the person did not wake it');
        assert.strictEqual((await actor(w.id)).status, 'timed_out');
        assert.deepStrictEqual(callsFor(w.task_id).map((c) => c.how), ['fail']);
        await on.runDeadlines();
        assert.deepStrictEqual(callsFor(w.task_id).map((c) => c.how), ['fail'], 'the deadline does not fire again');
    });

    await ok('the deadline, swept by two processes at once, fires once', async () => {
        const w = await timeWait(on);
        clock += 601_000;
        const fired = await Promise.all([on.runDeadlines(), make(true).runDeadlines()]);
        assert.strictEqual(fired[0] + fired[1], 1);
        assert.strictEqual((await held(w.id)).status, 'woken', 'to the SDK a time wait wakes at its time');
        assert.strictEqual((await actor(w.id)).status, 'timed_out', 'to Actor that is the timeout');
        assert.deepStrictEqual(callsFor(w.task_id).map((c) => c.how), ['told', 'notice']);
    });

    await ok('a wait made before the switch keeps the old path: Wake now and the deadline still end it', async () => {
        const w1 = await timeWait(off);
        assert.ok(await on.wakeByPerson(w1.id));
        assert.strictEqual((await actor(w1.id)).status, 'woken');
        const w2 = await timeWait(off);
        clock += 601_000;
        assert.strictEqual(await on.runDeadlines(), 1);
        assert.strictEqual((await actor(w2.id)).status, 'timed_out');
    });

    await ok('the day: an answer wakes through the SDK, a late one times out, an ended task stops its waits', async () => {
        const w1 = await timeWait(on, 'fail');
        const woke = await on.wakeForAnswer(w1.id);
        assert.strictEqual(woke.status, 'woken');
        assert.strictEqual((await held(w1.id)).status, 'woken');
        const w2 = await timeWait(on, 'fail');
        clock += 601_000;
        assert.strictEqual(await on.wakeForAnswer(w2.id), null);
        assert.strictEqual((await actor(w2.id)).status, 'timed_out');
        assert.deepStrictEqual(callsFor(w2.task_id).map((c) => c.how), ['fail']);
        const w3 = await timeWait(on);
        await on.closeForTask(w3.task_id);
        assert.strictEqual((await held(w3.id)).status, 'cancelled');
        assert.strictEqual((await actor(w3.id)).status, 'cancelled');
        assert.deepStrictEqual(callsFor(w3.task_id), [], 'an ended task is not resumed');
    });

    await ok('a database at every earlier migration (production, a fresh one) takes the SDK waits table on the next start', async () => {
        // openvibe-sdk's migrate keys on NNNN: a number another migration has, or one below the last applied, stops openDb.
        const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
        const nums = files.map((f) => f.slice(0, 4));
        assert.deepStrictEqual(nums.filter((x, i) => nums.indexOf(x) !== i), [], 'every migration has its own number');
        const mine = files.find((f) => /^\d{4}_actor_sdk_waits\.sql$/.test(f));
        const before = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-migrations-'));
        // The database as it stood before this one: later migrations come after it on a real start too.
        for (const f of files) if (f < mine) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
        const prod = await createTestDb({ migrations: before, store: process.env.ACTOR_TEST_STORE || 'pglite', service: 'actor', max: 1 });
        const owner = prod.directUrl ? createDb({ url: prod.directUrl, service: 'actor-test-owner', max: 1 }) : prod.db;
        try {
            await owner.migrate({ dir: MIGRATIONS, log: quiet });
            const applied = await prod.db.maybe('SELECT id FROM ov_migrations WHERE name = $1', ['actor_sdk_waits']);
            assert.strictEqual(applied && applied.id, mine.slice(0, 4));
            assert.ok(await prod.db.maybe("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'actor_sdk_waits'"));
        } finally {
            if (owner !== prod.db) await owner.close();
            await prod.close();
            fs.rmSync(before, { recursive: true, force: true });
        }
    });

    await ok('the day: an answer that lands late inside the day\'s transaction fails the task only once that commits, never on a rollback', async () => {
        const w1 = await timeWait(on, 'fail');
        clock += 601_000;
        let inside = null;
        await s.tx(async () => {
            assert.strictEqual(await on.wakeForAnswer(w1.id), null);
            inside = callsFor(w1.task_id).map((c) => c.how);
        });
        assert.deepStrictEqual(inside, [], 'nothing reaches the engine before the day commits');
        assert.deepStrictEqual(callsFor(w1.task_id).map((c) => c.how), ['fail'], 'after the commit on_timeout fails it, once');
        assert.strictEqual((await actor(w1.id)).status, 'timed_out');
        const w2 = await timeWait(on, 'fail');
        clock += 601_000;
        await assert.rejects(s.tx(async () => {
            assert.strictEqual(await on.wakeForAnswer(w2.id), null);
            throw new Error('the day rolled back');
        }), /rolled back/);
        assert.deepStrictEqual(callsFor(w2.task_id), [], 'a rolled-back day fails nothing');
        assert.strictEqual((await actor(w2.id)).status, 'waiting', 'and the wait is still there for the deadline loop');
        assert.strictEqual((await held(w2.id)).status, 'waiting');
        assert.strictEqual(await on.runDeadlines() >= 1, true);
        assert.deepStrictEqual(callsFor(w2.task_id).map((c) => c.how), ['fail'], 'the deadline then ends it, once');
    });

    await ok('a line with a control character still makes a wait, the same line in both rows (the switch on and off)', async () => {
        for (const waits of [on, off]) {
            const w = await waits.create({ taskId: await mkTask(), requester: A, source: 'time', seconds: 600, line: 'until the build\u0007 is\u001b[31m done\u007f' });
            assert.strictEqual(w.line, 'until the build is [31m done');
            if (waits === on) assert.strictEqual((await held(w.id)).line, w.line);
        }
        await assert.rejects(on.create({ taskId: await mkTask(), requester: A, source: 'time', seconds: 600, line: '\u0007\u0008' }), (e) => e.code === 'actor.wait.line');
    });

    await ok('an Actor row that cannot be written leaves no open SDK wait behind', async () => {
        await assert.rejects(on.create({ taskId: 'tsk_01JZ00000000000000000NOTASK', requester: A, source: 'time', seconds: 600 }));
        const open = await s.db.many("SELECT * FROM actor_sdk_waits WHERE ref = 'tsk_01JZ00000000000000000NOTASK' AND status = 'waiting'");
        assert.strictEqual(open.length, 0);
    });

    await ok('on: a device answer wakes the SDK wait once, resumes only its run with the answer as data; a second answer is refused', async () => {
        const taskId = await mkTask();
        const run = { store: s, waits: on, config: { baseUrl: 'https://openvibe.actor' }, requester: A, agentId: s.newId('agt'), taskId };
        const asked = await device.ask(run, 'device.location', { why: 'Find nearby help' });
        const waitId = asked.park.wait_id;
        assert.ok(await held(waitId), 'the SDK holds the device wait');
        await on.setRemaining(waitId, 60_000);
        const row = await approvals.get(s, A, asked.data.approval_id);
        const loc = { lat: 37.77, lng: -122.42, accuracy_m: 250, precise: false };
        // The same answer twice at once (a double tap): one is taken, the task resumes once.
        const [a, b] = await Promise.all([
            approvals.answer({ s, waits: on }, A, row.id, { decision: 'answer', location: loc }),
            approvals.answer({ s, waits: make(true) }, A, row.id, { decision: 'answer', location: loc }),
        ]);
        assert.strictEqual([a, b].filter((r) => r.row).length, 1);
        assert.strictEqual((await held(waitId)).status, 'woken');
        assert.strictEqual(JSON.parse(JSON.stringify((await held(waitId)).woken_by)).by, 'person');
        assert.strictEqual((await actor(waitId)).status, 'woken');
        const got = callsFor(taskId);
        assert.deepStrictEqual(got.map((c) => c.how), ['event']);
        assert.strictEqual(got[0].event.event_type, 'actor.device.answered');
        assert.strictEqual(got[0].event.payload.approval_id, row.id);
        assert.deepStrictEqual(got[0].event.payload.result.location, { lat: 37.77, lng: -122.42, accuracy_m: 1000, precise: false });
        assert.strictEqual((await approvals.answer({ s, waits: on }, A, row.id, { decision: 'answer', location: loc })).status, 409);
        assert.strictEqual(callsFor(taskId).length, 1, 'the same approval cannot resume twice');
    });

    await ok('on: a device answer for another person\'s run, or after the wait ended, wakes nothing', async () => {
        const taskId = await mkTask();
        const run = { store: s, waits: on, config: { baseUrl: 'https://openvibe.actor' }, requester: A, agentId: s.newId('agt'), taskId };
        const asked = await device.ask(run, 'device.camera', { why: 'Show the meter' });
        await on.setRemaining(asked.park.wait_id, 60_000);
        const row = await approvals.get(s, A, asked.data.approval_id);
        assert.strictEqual(await on.wakeDevice({ ...row, owner: 'user:usr_01JZ0000000000000000000BBB' }, { declined: true }), null);
        assert.strictEqual(await on.wakeDevice({ ...row, task_id: await mkTask() }, { declined: true }), null);
        assert.strictEqual((await held(asked.park.wait_id)).status, 'waiting');
        await on.cancel(asked.park.wait_id);
        assert.strictEqual(await on.wakeDevice(row, { declined: true }), null, 'a stopped wait is not woken by a late answer');
        assert.deepStrictEqual(callsFor(taskId).map((c) => c.how), ['notice']);
    });

    await ok('on: a device answer that lands past the deadline ends the wait as the deadline (on_timeout fail), once', async () => {
        const taskId = await mkTask();
        const run = { store: s, waits: on, config: { baseUrl: 'https://openvibe.actor' }, requester: A, agentId: s.newId('agt'), taskId };
        const asked = await device.ask(run, 'device.location', { why: 'Find nearby help' });
        await on.setRemaining(asked.park.wait_id, 60_000);
        const row = await approvals.get(s, A, asked.data.approval_id);
        clock += 6 * 3600_000 + 1000;
        assert.strictEqual(await on.wakeDevice(row, { declined: true }), null, 'the person did not wake it');
        assert.strictEqual((await actor(asked.park.wait_id)).status, 'timed_out');
        await on.runDeadlines();
        assert.deepStrictEqual(callsFor(taskId).map((c) => c.how), ['fail']);
    });

    await ok('on_timeout retry tries the step once more when the deadline ends the wait (the switch on and off)', async () => {
        for (const waits of [on, off]) {
            const w = await timeWait(waits, 'retry');
            clock += 601_000;
            await waits.runDeadlines();
            assert.strictEqual((await actor(w.id)).status, 'timed_out');
            assert.strictEqual(Number((await actor(w.id)).retries), 1);
            const got = callsFor(w.task_id);
            assert.deepStrictEqual(got.map((c) => c.how), ['notice'], waits === on ? 'on' : 'off');
            assert.match(got[0].notice, /Try that step again/);
            await waits.runDeadlines();
            assert.strictEqual(callsFor(w.task_id).length, 1, 'the retry is one shot');
        }
    });

    await ok('exported and erased with the person; ended rows pruned with their tasks, open ones kept', async () => {
        const entry = TABLES.find((t) => t.table === 'actor_sdk_waits');
        assert.ok(entry && entry.subject === 'owner' && entry.value('usr_X') === 'user:usr_X' && entry.erase === 'delete');
        // Made with the switch on, then the switch was turned off: the old loop ends the Actor row, the SDK's stays waiting.
        const stale = await timeWait(on, 'ask', 600);
        clock += 601_000;
        await off.runDeadlines();
        assert.strictEqual((await held(stale.id)).status, 'waiting');
        clock += 31 * 86_400_000;
        const open = await timeWait(on);
        await sdkWaits.prune(s);
        assert.strictEqual(Number((await s.db.maybe("SELECT count(*)::int AS n FROM actor_sdk_waits WHERE status <> 'waiting'")).n), 0);
        assert.strictEqual(await held(stale.id), null, 'a wait 30 days past its deadline goes with its task, though nothing ended it');
        assert.ok(await held(open.id), 'an open wait is never pruned');
    });

    await d.close();
})().catch((e) => { console.error(e); process.exit(1); });
