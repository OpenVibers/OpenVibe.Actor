'use strict';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    try {
        const a = t.network.addUser('pages-a');
        const b = t.network.addUser('pages-b');
        await check('signed-out pages redirect and signed-in forms work without JS', async () => {
            assert.strictEqual((await t.get('/me/agents')).status, 303);
            const listing = await t.get('/me/agents', { as: a });
            assert.strictEqual(listing.status, 200);
            assert.match(listing.text, /<form method="post" action="\/me\/agents">/);
            assert.match(listing.text, /href="\/css\/agents\.css\?v=[^"]+"/, 'the agents stylesheet loads only here');
            assert.strictEqual((await t.get('/css/agents.css')).status, 200);
            const cross = await t.get('/me/agents', { as: a, form: { name: 'Cross site' }, headers: { 'sec-fetch-site': 'cross-site' } });
            assert.strictEqual(cross.status, 403);
            const create = await t.get('/me/agents', { as: a, form: { name: 'Plain form', instructions: 'Help me.', mode: 'balanced', budget_per_run_usd: '0.02', daily_runs_max: '2', schedule: 'off', schedule_at: '', schedule_dow: '', status: 'active' }, headers: SAME });
            assert.strictEqual(create.status, 303);
            const id = create.headers.get('location').split('/').pop();
            const own = await t.get(`/me/agents/${id}`, { as: a });
            assert.match(own.text, /Run now/);
            assert.ok(own.text.includes(`https://openvibe.watch/watches/new?template=event&amp;agent_id=${id}`), 'a link to wake it from Watch');
            assert.match(own.text, /Forget everything/);
            assert.strictEqual((await t.get(`/me/agents/${id}/memory`, { as: a, form: { text: 'Remember this.' }, headers: SAME })).status, 303);
            const withNote = await t.get(`/me/agents/${id}`, { as: a });
            assert.match(withNote.text, /Remember this\./);
            assert.strictEqual((await t.get(`/me/agents/${id}/forget`, { as: a, method: 'POST', form: {}, headers: SAME })).status, 303);
            assert.ok(!(await t.get(`/me/agents/${id}`, { as: a })).text.includes('Remember this.'));
            assert.strictEqual((await t.get(`/me/agents/${id}`, { as: b })).status, 404);
            assert.strictEqual((await t.get(`/me/agents/${id}/forget`, { as: a })).status, 200);
            assert.strictEqual((await t.get(`/me/agents/${id}/forget`, { as: b })).status, 404);
        });
        await check('templates fill the form, and an agent is not made while a part in <angle brackets> is left', async () => {
            const listing = await t.get('/me/agents', { as: a });
            ['job-search', 'research-brief', 'price-watch', 'morning-briefing', 'make-something'].forEach((id) => assert.ok(listing.text.includes(`href="/me/agents?template=${id}#create"`), id));
            const chosen = await t.get('/me/agents?template=job-search', { as: a });
            assert.match(chosen.text, /<h2>(?:<svg[^>]*>[\s\S]*?<\/svg>)?Create: Job search<\/h2>/);
            assert.match(chosen.text, /value="Job search"/);
            assert.match(chosen.text, /Find job listings posted in the last day for &lt;the role you want/);
            // 11-18: choices are chips: the template's schedule is the checked one, and the form opens by itself.
            assert.match(chosen.text, /<input type="radio" name="schedule" value="daily" checked>/);
            assert.match(chosen.text, /<details class="pa-panel pa-fold" id="create" open>/);
            assert.ok(!/<select name="(mode|schedule|status|schedule_dow)"/.test(chosen.text), 'no native selects in the form');
            const base = { name: 'Job search', mode: 'balanced', budget_per_run_usd: '0.02', daily_runs_max: '1', schedule: 'daily', schedule_at: '08:00', schedule_dow: '', status: 'active' };
            const unfilled = await t.get('/me/agents', { as: a, form: { ...base, instructions: 'Find jobs: <the role you want>.' }, headers: SAME });
            assert.strictEqual(unfilled.status, 422);
            assert.match(unfilled.text, /Fill in the parts in &lt;angle brackets&gt; first/);
            const filled = await t.get('/me/agents', { as: a, form: { ...base, instructions: 'Find jobs: a junior video editor, remote.' }, headers: SAME });
            assert.strictEqual(filled.status, 303);
        });
        await check('quiet hours from the form: saved, shown, and a time inside them refused', async () => {
            assert.match((await t.get('/me/agents', { as: a })).text, /name="quiet_from" type="time"/);
            const base = { name: 'Hourly', instructions: 'Check the page.', mode: 'balanced', budget_per_run_usd: '0.02', daily_runs_max: '3', schedule_dow: '', status: 'active' };
            const made = await t.get('/me/agents', { as: a, form: { ...base, schedule: 'hourly', schedule_at: '', quiet_from: '22:00', quiet_to: '07:00' }, headers: SAME });
            assert.strictEqual(made.status, 303);
            const own = await t.get(made.headers.get('location'), { as: a });
            assert.match(own.text, /Every hour, quiet 22:00–07:00 UTC/);
            const inside = await t.get('/me/agents', { as: a, form: { ...base, schedule: 'daily', schedule_at: '23:00', quiet_from: '22:00', quiet_to: '07:00' }, headers: SAME });
            assert.strictEqual(inside.status, 422);
            assert.match(inside.text, /inside the quiet hours/);
        });
    } finally { await t.close(); }
    done();
})();
