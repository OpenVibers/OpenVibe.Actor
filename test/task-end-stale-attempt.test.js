'use strict';
/**
 * Plan 18, AW-06: a run that is still finishing after a newer attempt of its task started never ends the task. The
 * attempt is the task row's `resumes` when the run began; its end event, the person's "done" or "failed" notice, the
 * webhook, the receipt and the row's final state are written only while the row still counts that attempt.
 *
 * On the real engine and loop with the stand-in providers: the loop is held at its start, the row is moved on to a
 * newer attempt the way a restart elsewhere does (state queued, resumes + 1), then the old run is let go.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const SAME = { 'sec-fetch-site': 'same-origin' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => {
    const end = Date.now() + ms;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > end) throw new Error('timed out waiting');
        await sleep(20);
    }
};

(async () => {
    const ended = [];
    // Called once while the next "done"/"failed" notice goes out (a slow notifier): the test moves the task on there.
    let duringNotice = null;
    const t = await boot({ notifier: { needsYou: async () => {}, taskEnded: async (n) => {
        ended.push(n);
        if (duringNotice) { const f = duringNotice; duringNotice = null; await f(n); }
    } } });
    let failures = false;
    try {
        t.config.loop.selfReflections = 0;
        const bea = t.network.addUser('bea');
        const s = t.ctx.s;
        const hooks = [];
        const enqueue = t.ctx.webhooks.enqueue;
        t.ctx.webhooks.enqueue = async (id, state) => { hooks.push({ id, state }); return enqueue(id, state); };

        // The loop is held until the test lets it go; `fail` makes the held run throw instead of answering.
        const realRun = t.ctx.loop.run;
        let held = null;
        // Off: every run is held at its start. On: a run goes straight through (the newer attempt of a check below).
        let straight = false;
        const runs = [];
        t.ctx.loop.run = async (args) => {
            runs.push(args.taskId);
            if (straight) return realRun(args);
            const gate = {};
            gate.open = new Promise((resolve) => { gate.go = resolve; });
            held = { taskId: args.taskId, gate };
            const how = await gate.open;
            if (how === 'fail') throw new Error('the model went away');
            return realRun(args);
        };
        const start = async (task) => {
            held = null;
            t.providers.reset();
            const res = await t.get('/api/v1/tasks', { as: bea, json: { task, mode: 'balanced' }, headers: SAME });
            assert.strictEqual(res.status, 201, res.text);
            const id = res.json().id;
            await until(() => held && held.taskId === id);
            return id;
        };
        const idle = () => until(() => t.ctx.engine.status().running === 0);
        const newerAttempt = (id) => s.db.query("UPDATE tasks SET state = 'queued', resumes = COALESCE(resumes, 0) + 1, finished_at = NULL WHERE id = $1", [id]);
        const ends = async (id) => (await store.eventsAfter(s, id, 0)).filter((e) => e.kind === 'end');

        await check('a run whose task a newer attempt took over cannot mark it done', async () => {
            const id = await start('What is the capital of France?');
            await newerAttempt(id);
            held.gate.go('answer');
            await idle();
            const row = await store.getTask(s, id);
            assert.strictEqual(row.state, 'queued', 'the newer attempt still holds the task');
            assert.strictEqual(Number(row.resumes), 1);
            assert.strictEqual(row.finished_at, null);
            assert.strictEqual(row.result, null, 'no answer from the old run');
            assert.strictEqual(row.receipt, null, 'no receipt from the old run');
            assert.deepStrictEqual(await ends(id), [], 'no end event');
            assert.ok(!(await store.eventsAfter(s, id, 0)).some((e) => e.kind === 'state' && e.state === 'verifying'), 'nor an old "verifying" over the newer attempt\'s "queued"');
            assert.ok(!ended.some((n) => n.taskId === id), 'the person is not told it is done');
            assert.ok(!hooks.some((h) => h.id === id), 'no webhook hears an end');
            assert.match(t.logs(), /task state not written: a newer attempt of this task has started \(stale attempt 0, succeeded\)/);
        });

        await check('nor failed', async () => {
            const id = await start('What is the capital of Spain?');
            await newerAttempt(id);
            held.gate.go('fail');
            await idle();
            const row = await store.getTask(s, id);
            assert.strictEqual(row.state, 'queued');
            assert.strictEqual(row.error_code, null);
            assert.deepStrictEqual(await ends(id), []);
            assert.ok(!ended.some((n) => n.taskId === id));
            assert.ok(!hooks.some((h) => h.id === id));
        });

        await check('the store fences a write to the attempt the row counts; one that proves nothing writes nothing', async () => {
            const id = await start('What is the capital of Italy?');
            await newerAttempt(id);
            held.gate.go('answer');
            await idle();
            assert.strictEqual(await store.updateTask(s, id, { state: 'failed' }, { attempt: 0 }), null);
            assert.strictEqual(await store.appendEvent(s, id, { at: s.iso(), kind: 'end', state: 'failed' }, { attempt: 0 }), null);
            assert.strictEqual((await store.updateTask(s, id, { state: 'succeeded' }, { attempt: 1 })).state, 'succeeded');
            assert.strictEqual((await store.appendEvent(s, id, { at: s.iso(), kind: 'end', state: 'succeeded' }, { attempt: 1 })).state, 'succeeded');
            for (const bad of [-1, 1.5, 'one', true, '']) assert.strictEqual(await store.updateTask(s, id, { state: 'failed' }, { attempt: bad }), null, String(bad));
            assert.strictEqual(await store.updateTask(s, 'tsk_not_there', { state: 'failed' }, { attempt: 0 }), null, 'a task that is not there');
            assert.strictEqual((await store.getTask(s, id)).state, 'succeeded');
            assert.strictEqual((await ends(id)).length, 1);
        });

        await check('a run that still holds its task (a row from before resumes were counted) ends it once', async () => {
            const id = await start('What is the capital of Portugal?');
            assert.strictEqual((await store.getTask(s, id)).resumes, null, 'a new row counts no resumes yet');
            held.gate.go('answer');
            const row = await t.waitFor(id);
            await idle();
            assert.strictEqual(row.state, 'succeeded', row.error_detail || '');
            assert.ok(row.finished_at);
            assert.strictEqual((await ends(id)).length, 1, 'one end event');
            assert.strictEqual(ended.filter((n) => n.taskId === id && n.state === 'succeeded').length, 1, 'told once');
            assert.ok(hooks.some((h) => h.id === id && h.state === 'succeeded') || !(await store.getTask(s, id)).webhooks, 'the webhook hears it when one is set');
        });

        // The newer attempt is counted after the run's first check, while its end is on its way: the statement that
        // writes the end event, and the one that writes the row, each find the newer count and write nothing.
        const raceAt = async (where) => {
            const id = await start(`What is the capital of ${where === 'event' ? 'Greece' : 'Norway'}?`);
            const isAttempt = store.isAttempt;
            const updateTask = store.updateTask;
            let moved = false;
            const move = async () => { if (!moved) { moved = true; await newerAttempt(id); } };
            if (where === 'event') {
                store.isAttempt = async (...a) => { const yes = await isAttempt(...a); if (a[1] === id) await move(); return yes; };
            } else {
                store.isAttempt = async (...a) => isAttempt(...a);
                store.updateTask = async (sx, tid, patch, opts) => {
                    if (tid === id && patch && patch.state === 'succeeded') await move();
                    return updateTask(sx, tid, patch, opts);
                };
            }
            try {
                held.gate.go('answer');
                await idle();
            } finally { store.isAttempt = isAttempt; store.updateTask = updateTask; }
            assert.ok(moved, 'the newer attempt was counted mid-end');
            return id;
        };

        await check('a newer attempt counted between the check and the end event: no end event, no row', async () => {
            const id = await raceAt('event');
            const row = await store.getTask(s, id);
            assert.strictEqual(row.state, 'queued');
            assert.deepStrictEqual(await ends(id), []);
            assert.ok(!ended.some((n) => n.taskId === id));
            assert.ok(!hooks.some((h) => h.id === id));
        });

        await check('a newer attempt counted right before the row is written: the row stays the newer attempt\'s', async () => {
            const id = await raceAt('row');
            const row = await store.getTask(s, id);
            assert.strictEqual(row.state, 'queued');
            assert.strictEqual(row.result, null);
            assert.strictEqual(row.finished_at, null);
            assert.ok(!hooks.some((h) => h.id === id), 'no webhook for an end that was not written');
        });

        // A wait that ends (engine.resumeWithEvent, the real wake) while the run is writing its end: the end event is
        // out, the person is being told "done", the row is not written yet. Before, the wake counted a newer attempt,
        // the old row was refused, and the task ran again and ended a second time (two end events; a reader of the
        // stream stops at the first). The end goes out whole. In this process the wake waits for the run to end
        // (main's rule, test/wait-wake-while-parking.test.js) and then finds the task ended; a wake from another
        // process is refused by store.requeue (the last check below).
        await check('a wake while the run writes its end does not start the task again: one end, one run', async () => {
            const id = await start('What is the capital of Sweden?');
            let woke;
            duringNotice = async (n) => { if (n.taskId === id) woke = await t.ctx.engine.resumeWithEvent(id, { event: null, notice: 'The wait is over.' }); };
            straight = true;
            try {
                held.gate.go('answer');
                await until(async () => woke !== undefined && t.ctx.engine.status().running === 0 && t.ctx.engine.status().waiting === 0);
            } finally { straight = false; duringNotice = null; }
            const row = await store.getTask(s, id);
            assert.ok(woke && woke.id === id && woke.resumes === null, 'the wake waits for the run, counting no newer attempt');
            assert.strictEqual(row.state, 'succeeded', row.error_detail || '');
            assert.strictEqual(row.resumes, null, 'no newer attempt was counted');
            assert.ok(row.finished_at && row.result);
            assert.strictEqual((await ends(id)).length, 1, 'one end event');
            assert.strictEqual(runs.filter((r) => r === id).length, 1, 'the task ran once');
            assert.strictEqual(ended.filter((n) => n.taskId === id).length, 1, 'told once');
        });

        // The other order: the wake comes before the end event, while the run is still in this process. The wake
        // counts no newer attempt until the run has ended (main's rule, plan 18 AW-06: else the run's last checkpoint
        // is fenced); the run then ends the task once, and the wake finds it ended. A newer attempt counted before the
        // end (a restart elsewhere) is the first checks above: the old end writes nothing.
        await check('a wake before the end waits for the run: the run ends the task once, no second run', async () => {
            const id = await start('What is the capital of Finland?');
            const woke = await t.ctx.engine.resumeWithEvent(id, { event: null, notice: 'The wait is over.' });
            assert.ok(woke && woke.id === id, 'the wake is taken');
            assert.strictEqual((await store.getTask(s, id)).resumes, null, 'no newer attempt is counted while the run is in flight');
            straight = true;
            try {
                held.gate.go('answer');
                await until(async () => t.ctx.engine.status().running === 0 && t.ctx.engine.status().waiting === 0 && (await ends(id)).length > 0);
                await idle();
            } finally { straight = false; }
            const row = await store.getTask(s, id);
            assert.strictEqual(row.state, 'succeeded', row.error_detail || '');
            assert.strictEqual(row.resumes, null, 'the deferred wake found the task ended and counted nothing');
            assert.ok(row.finished_at && row.result);
            const last = await ends(id);
            assert.strictEqual(last.length, 1, 'one end event');
            assert.strictEqual(last[0].state, 'succeeded');
            assert.strictEqual(runs.filter((r) => r === id).length, 1, 'the task ran once');
            assert.strictEqual(ended.filter((n) => n.taskId === id).length, 1, 'told once');
        });

        await check('the store: a task whose attempt wrote its end is not queued again; one queued after it is', async () => {
            const id = await start('What is the capital of Denmark?');
            await store.appendEvent(s, id, { at: s.iso(), kind: 'end', state: 'succeeded' }, { attempt: 0 });
            assert.strictEqual(await store.requeue(s, id), null, 'ending: not queued');
            assert.strictEqual((await store.getTask(s, id)).resumes, null);
            await store.appendEvent(s, id, { at: s.iso(), kind: 'state', state: 'queued' });
            const again = await store.requeue(s, id);
            assert.ok(again && again.state === 'queued' && Number(again.resumes) === 1, 'an end from before the last queueing is not this attempt\'s');
            assert.strictEqual(await store.requeue(s, 'tsk_not_there'), null);
            await store.updateTask(s, id, { state: 'failed', finished_at: s.iso() });
            assert.strictEqual(await store.requeue(s, id), null, 'an ended task');
            held.gate.go('fail');
            await idle();
        });
    } catch (err) {
        failures = true;
        console.error(err);
    } finally {
        await t.close();
    }
    if (failures) process.exit(1);
    done();
})();
