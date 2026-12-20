'use strict';
/**
 * The complete receipt ledger and scorecard (A8): after a real priced Actor run (the stand-in provider's
 * usage is priced by the engine like a real step, never written by hand here), GET /receipts returns one
 * receipt per journalled task joining the journal's recorded step costs with the task's measured cost,
 * state and model switches; GET /scorecard rolls the same journal up inside the selected window only.
 * Pruning the older task (the real store.prune, which SETs its journal rows' task_id NULL) must not fold
 * it into a null-ID receipt ahead of the live ones or end cursor pagination early. Another person's
 * ledger stays empty (owner-scoped).
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const tasks = require('../server/tasks/store');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}
const isoDaysAgo = (days, at = 'T23:59:59.000Z') => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) + at;
(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '1' },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const owner = 'user:' + bea.subject;
        await api(bea);
        await api(bea, '/goals', { text: 'Research a useful topic', lane: 'brief_me' });
        await api(bea, '/resume', {});
        t.config.loop.selfReflections = 0;
        t.providers.reset(); t.providers.state.smart = 'tool';
        t.providers.state.script = [{ content: 'I need your preferred city.', tool_calls: [{ id: 'ask_1', type: 'function', function: {
            name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?', options: ['Paris', 'Berlin'] }),
        } }] }];
        const [id] = await t.ctx.day.tick();
        assert.ok(id, 'a due goal starts a task');
        const ask = await until(async () => (await t.ctx.day.asks(owner))[0]);
        const switched = await api(bea, `/runs/${id}/model`, { model: 'openvibe' });
        assert.equal(switched.status, 200, switched.text);
        const answered = await api(bea, '/asks/' + ask.id + '/answer', { text: 'Berlin' });
        assert.equal(answered.status, 200, answered.text);
        const end = await t.waitFor(id);
        assert.equal(end.state, 'succeeded', end.error_detail);
        const measured = Number(end.cost_usd);
        assert.ok(measured > 0, 'the real run was priced by the engine, not written by this test');

        const receipts = (await api(bea, '/receipts')).json();
        const mine = receipts.items.find((x) => x.id === id);
        assert.ok(mine, 'the completed task has a receipt');
        assert.equal(mine.state, 'succeeded');
        assert.ok(Math.abs(Number(mine.estimated_usd) - measured) < 1e-8, 'receipt carries the measured task cost');
        const journal = (await api(bea, '/journal?limit=100')).json();
        const journalSum = journal.items.filter((x) => x.task_id === id).reduce((sum, x) => sum + Number(x.cost_usd), 0);
        assert.ok(journalSum > 0, 'the priced steps journalled real cost');
        assert.ok(Math.abs(Number(mine.recorded_usd) - journalSum) < 1e-8, 'recorded_usd is the journal sum, step by step');
        assert.ok(Math.abs(Number(mine.recorded_usd) - measured) < 1e-8, 'the journal sums to the measured run cost');
        assert.ok(Number(mine.journal_rows) >= 1);
        assert.ok((mine.model_switches || []).some((x) => x.model === 'openvibe'), 'receipt carries the real model switch');

        const card = (await api(bea, '/scorecard?days=30')).json();
        assert.equal(card.owner, owner);
        assert.ok(card.tasks >= 1, 'scorecard counts the task');
        assert.ok(Math.abs(Number(card.recorded_usd) - journalSum) < 1e-8, 'scorecard recorded_usd matches the ledger');
        assert.ok(card.active_days >= 1);
        assert.equal(card.model_switches, 1, 'the recent switch counts in the 30-day window');

        // The scorecard window is honest both ways: backdate the switch and one journal row by 40 days
        // (late-night UTC stamps); the 30-day card must drop both, the 90-day card must keep them.
        const runRow = await t.ctx.s.db.maybe('SELECT model_switches FROM actor_day_runs WHERE task_id=$1', [id]);
        const backdated = runRow.model_switches.map((x) => ({ ...x, at: isoDaysAgo(40) }));
        await t.ctx.s.db.query('UPDATE actor_day_runs SET model_switches=$2::jsonb WHERE task_id=$1', [id, JSON.stringify(backdated)]);
        const row = journal.items.find((x) => x.task_id === id && Number(x.cost_usd) > 0);
        assert.ok(row, 'a priced journal row to backdate');
        await t.ctx.s.db.query('UPDATE actor_day_journal SET created_at=$2 WHERE id=$1', [row.id, isoDaysAgo(40)]);
        const card30 = (await api(bea, '/scorecard?days=30')).json();
        assert.equal(card30.model_switches, 0, 'a switch older than the window does not count');
        assert.ok(Math.abs(Number(card30.recorded_usd) - (journalSum - Number(row.cost_usd))) < 1e-8, 'the backdated spend leaves the 30-day window');
        const card90 = (await api(bea, '/scorecard?days=90')).json();
        assert.equal(card90.model_switches, 1, 'the same switch counts in the 90-day window');
        assert.ok(Math.abs(Number(card90.recorded_usd) - journalSum) < 1e-8, 'the 90-day window keeps the spend');
        assert.equal(card90.active_days, card30.active_days + 1, 'the late UTC stamp is its own day in the wide window only');

        // A second live task, then prune the first for real: its journal rows lose their task_id.
        const goal2 = (await api(bea, '/goals', { text: 'Summarise the week', lane: 'brief_me' })).json();
        assert.ok(goal2.id, 'the second goal was saved');
        await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(Date.now() - 60000).toISOString()]);
        t.providers.state.script = [{ content: 'All done.' }];
        const [id2] = await t.ctx.day.tick();
        assert.ok(id2 && id2 !== id, 'a second due goal starts');
        assert.equal((await t.waitFor(id2)).state, 'succeeded');
        await t.ctx.s.db.query('UPDATE tasks SET created_at=$2 WHERE id=$1', [id, isoDaysAgo(40, 'T00:00:00.000Z')]);
        assert.ok((await tasks.prune(t.ctx.s)) >= 1, 'the real prune removes the aged task');
        const orphaned = await t.ctx.s.db.maybe('SELECT count(*) AS n FROM actor_day_journal WHERE owner=$1 AND task_id IS NULL', [owner]);
        assert.ok(Number(orphaned.n) >= 1, 'pruning folded the old journal rows to a null task_id');

        // Pagination walks live receipts only: the null-ID group must not lead page one or end the walk.
        const walked = [];
        let cursor = '';
        for (let page = 0; page < 5; page++) {
            const res = (await api(bea, '/receipts?limit=1' + (cursor ? `&before=${cursor}` : ''))).json();
            walked.push(...res.items);
            if (!res.items.length || !res.next_cursor) break;
            cursor = res.next_cursor;
        }
        assert.deepEqual(walked.map((x) => x.id), [id2], 'only the live receipt remains, reachable by cursor');
        assert.ok(walked.every((x) => x.id), 'no null-ID receipt in any page');

        // A fractional or nonsense page limit is refused, never a database error.
        assert.equal((await api(bea, '/receipts?limit=33.7')).status, 422, 'a fractional limit is refused');
        assert.equal((await api(bea, '/receipts?limit=abc')).status, 422, 'a nonsense limit is refused');
        assert.equal((await api(bea, '/journal?limit=1.5')).status, 422, 'the journal page limit is refused too');
        assert.equal((await api(bea, '/receipts?limit=2')).status, 200, 'a whole limit still serves');

        // Another person sees their own empty ledger, never bea's.
        assert.equal((await api(other, '/receipts')).json().items.length, 0, 'another person has no receipts here');
        const otherCard = (await api(other, '/scorecard')).json();
        assert.equal(otherCard.tasks, 0, 'another person scorecard is empty');
        assert.equal(otherCard.recorded_usd, 0);

        console.log('actor receipts: priced ledger, honest window, prune-safe pagination, owner-scoped');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`RECEIPTS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
