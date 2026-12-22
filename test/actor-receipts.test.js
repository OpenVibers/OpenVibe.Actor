'use strict';
/**
 * The complete receipt ledger and scorecard (A8): after a real priced Actor run (the stand-in provider's
 * usage is priced by the engine like a real step, never written by hand here), GET /receipts returns one
 * receipt per journalled task joining the journal's recorded step costs with the task's measured cost,
 * state and model switches; GET /scorecard rolls the owner's last N UTC days up from the daily ledger.
 * The person switches the model and answers in the gap between the ask and the run parking, the race
 * PostgreSQL CI hit: the run must still resume at once. A charge made just before UTC midnight and
 * journalled just after stays on the day it was charged. Pruning the older task (the real store.prune,
 * which SETs its journal rows' task_id NULL and deletes its run row) keeps its run, switch and spend in
 * the scorecard, and must not fold it into a null-ID receipt ahead of the live ones or end cursor
 * pagination early. Another person's ledger stays empty (owner-scoped).
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const tasks = require('../server/tasks/store');
const SAME = { 'sec-fetch-site': 'same-origin' };
const DAY = 86400000;
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-8;
(async () => {
    // Actor's clock (s.now) may be moved for the midnight case below; timers keep the real one.
    let shift = 0;
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '1' },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} }, now: () => Date.now() + shift });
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
        // The person switches and answers after the ask exists but before the run has parked (no remaining_ms yet):
        // the order PostgreSQL CI produced. Hooked once, at the engine's own park, so the order is certain.
        const waits = t.ctx.waits;
        const setRemaining = waits.setRemaining;
        let early = null;
        waits.setRemaining = async (waitId, ms) => {
            waits.setRemaining = setRemaining;
            const wait = await waits.get(waitId);
            const ask = (await t.ctx.day.asks(owner))[0];
            const switched = await api(bea, `/runs/${wait.task_id}/model`, { model: 'openvibe' });
            const answered = await api(bea, '/asks/' + ask.id + '/answer', { text: 'Berlin' });
            early = { parked: wait.remaining_ms != null, switched, answered };
            return setRemaining(waitId, ms);
        };
        const [id] = await t.ctx.day.tick();
        assert.ok(id, 'a due goal starts a task');
        const end = await t.waitFor(id);
        assert.ok(early, 'the run parked on its ask');
        assert.equal(early.parked, false, 'the answer came before the run had parked');
        assert.equal(early.switched.status, 200, early.switched.text);
        assert.equal(early.answered.status, 200, early.answered.text);
        assert.equal(end.state, 'succeeded', end.error_detail);
        const measured = Number(end.cost_usd);
        assert.ok(measured > 0, 'the real run was priced by the engine, not written by this test');

        const receipts = (await api(bea, '/receipts')).json();
        const mine = receipts.items.find((x) => x.id === id);
        assert.ok(mine, 'the completed task has a receipt');
        assert.equal(mine.state, 'succeeded');
        assert.ok(near(mine.estimated_usd, measured), 'receipt carries the measured task cost');
        const journal = (await api(bea, '/journal?limit=100')).json();
        const journalSum = journal.items.filter((x) => x.task_id === id).reduce((sum, x) => sum + Number(x.cost_usd), 0);
        assert.ok(journalSum > 0, 'the priced steps journalled real cost');
        assert.ok(near(mine.recorded_usd, journalSum), 'recorded_usd is the journal sum, step by step');
        assert.ok(near(mine.recorded_usd, measured), 'the journal sums to the measured run cost');
        assert.ok(Number(mine.journal_rows) >= 1);
        assert.ok((mine.model_switches || []).some((x) => x.model === 'openvibe'), 'receipt carries the real model switch');

        const card = (await api(bea, '/scorecard?days=30')).json();
        assert.equal(card.owner, owner);
        assert.equal(card.tasks, 1, 'scorecard counts the run');
        assert.ok(near(card.recorded_usd, measured), 'scorecard spend is what was charged');
        assert.ok(card.active_days >= 1);
        assert.equal(card.model_switches, 1, 'the recent switch counts in the 30-day window');

        // A charge just before UTC midnight 30 days ago, journalled just after (day 29 ago): the spend belongs to the
        // day it was charged, so the 30-day card (days 29 ago..today) leaves it out and the 31-day card keeps it.
        // The charge is the engine's meter by hand (task cost up, then recordSpend), with Actor's clock moved.
        const today = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
        const late = 0.004321;
        shift = today - 29 * DAY - 10000 - Date.now();
        const priced = await t.ctx.s.db.maybe('SELECT cost_usd FROM tasks WHERE id=$1', [id]);
        await tasks.updateTask(t.ctx.s, id, { cost_usd: Number(priced.cost_usd) + late });
        await t.ctx.day.recordSpend(id, late);
        shift = today - 29 * DAY + 500 - Date.now();
        await t.ctx.day.event(id, { kind: 'output', step: 'text', text: 'Noted a late step.' });
        shift = 0;
        const lateRow = await t.ctx.s.db.maybe("SELECT * FROM actor_day_journal WHERE task_id=$1 AND text='Noted a late step.'", [id]);
        assert.equal(lateRow.created_at.slice(0, 10), new Date(today - 29 * DAY).toISOString().slice(0, 10), 'journalled after midnight');
        assert.ok(near(lateRow.cost_usd, late), 'the late row carries the charge made before midnight');
        const card30 = (await api(bea, '/scorecard?days=30')).json();
        assert.ok(near(card30.recorded_usd, measured), 'a charge made before the window stays out of it, whatever day journalled it');
        assert.equal(card30.journal_rows, card.journal_rows + 1, 'the late journal row is in the window');
        assert.equal(card30.active_days, card.active_days + 1, 'the day of the late journal row is active');
        const card31 = (await api(bea, '/scorecard?days=31')).json();
        assert.ok(near(card31.recorded_usd, measured + late), 'the charge counts on its own day');
        assert.equal(card31.active_days, card30.active_days + 1, 'the charge day is active too');
        assert.equal(card31.from, new Date(today - 30 * DAY).toISOString().slice(0, 10));

        // A second live task, then prune the first for real: its journal rows lose their task_id.
        const goal2 = (await api(bea, '/goals', { text: 'Summarise the week', lane: 'brief_me' })).json();
        assert.ok(goal2.id, 'the second goal was saved');
        await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(Date.now() - 60000).toISOString()]);
        t.providers.state.script = [{ content: 'All done.' }];
        const [id2] = await t.ctx.day.tick();
        assert.ok(id2 && id2 !== id, 'a second due goal starts');
        assert.equal((await t.waitFor(id2)).state, 'succeeded');
        const kept = (await api(bea, '/scorecard?days=90')).json();
        assert.equal(kept.tasks, 2, 'both runs count before the prune');
        assert.equal(kept.model_switches, 1);
        await t.ctx.s.db.query('UPDATE tasks SET created_at=$2 WHERE id=$1', [id, new Date(today - 40 * DAY).toISOString()]);
        assert.ok((await tasks.prune(t.ctx.s)) >= 1, 'the real prune removes the aged task');
        const orphaned = await t.ctx.s.db.maybe('SELECT count(*) AS n FROM actor_day_journal WHERE owner=$1 AND task_id IS NULL', [owner]);
        assert.ok(Number(orphaned.n) >= 1, 'pruning folded the old journal rows to a null task_id');
        assert.equal(await t.ctx.s.db.maybe('SELECT task_id FROM actor_day_runs WHERE task_id=$1', [id]), null, 'its run row went with it');
        // The 90-day card still sees the pruned task's run and switch beside its spend: one population, not a mix.
        const after = (await api(bea, '/scorecard?days=90')).json();
        assert.equal(after.tasks, kept.tasks, 'a pruned run in the window still counts');
        assert.equal(after.model_switches, kept.model_switches, 'a pruned run\'s switch in the window still counts');
        assert.ok(near(after.recorded_usd, kept.recorded_usd), 'and its spend stays');
        assert.equal(after.journal_rows, kept.journal_rows);
        assert.equal(after.active_days, kept.active_days);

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

        console.log('actor receipts: early answer resumes, spend on its charge day, prune-safe scorecard and pagination, owner-scoped');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`RECEIPTS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
