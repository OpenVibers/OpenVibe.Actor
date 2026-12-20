'use strict';
/**
 * The complete receipt ledger and scorecard (A8): after a real Actor run, GET /receipts
 * returns one receipt per journalled task joining the journal's recorded step costs with
 * the task's measured cost, state and model switches, and GET /scorecard rolls the same
 * journal up. Another person's receipts and scorecard stay empty (owner-scoped).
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
(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        await api(bea);
        await api(bea, '/goals', { text: 'Research a useful topic', lane: 'brief_me' });
        await api(bea, '/resume', {});
        t.providers.state.script = [{ content: 'All done.' }];
        const [id] = await t.ctx.day.tick();
        assert.ok(id, 'a due goal starts a task');
        const end = await t.waitFor(id);
        assert.equal(end.state, 'succeeded', end.error_detail);

        // Measured cost lands on the task and the usage ledger (the tail of actor-day.test.js does the same).
        await tasks.updateTask(t.ctx.s, id, { cost_usd: 0.25 });
        await t.ctx.day.recordSpend(id, 0.25);

        const receipts = (await api(bea, '/receipts')).json();
        assert.ok(Array.isArray(receipts.items), 'receipts items present');
        const mine = receipts.items.find((x) => x.id === id);
        assert.ok(mine, 'the completed task has a receipt');
        assert.equal(mine.state, 'succeeded');
        assert.equal(Number(mine.estimated_usd), 0.25, 'receipt carries the measured task cost');
        const journal = (await api(bea, '/journal')).json();
        const journalSum = journal.items.filter((x) => x.task_id === id).reduce((sum, x) => sum + Number(x.cost_usd), 0);
        assert.ok(Math.abs(Number(mine.recorded_usd) - journalSum) < 1e-8, 'recorded_usd is the journal sum, step by step');
        assert.ok(Number(mine.journal_rows) >= 1);

        const card = (await api(bea, '/scorecard?days=30')).json();
        assert.equal(card.owner, 'user:' + bea.subject);
        assert.ok(card.tasks >= 1, 'scorecard counts the task');
        assert.ok(Math.abs(Number(card.recorded_usd) - journalSum) < 1e-8, 'scorecard recorded_usd matches the ledger');
        assert.ok(card.active_days >= 1);

        // Another person sees their own empty ledger, never bea's.
        assert.equal((await api(other, '/receipts')).json().items.length, 0, 'another person has no receipts here');
        const otherCard = (await api(other, '/scorecard')).json();
        assert.equal(otherCard.tasks, 0, 'another person scorecard is empty');
        assert.equal(otherCard.recorded_usd, 0);

        console.log('actor receipts: ledger and scorecard hold, owner-scoped');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`RECEIPTS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
