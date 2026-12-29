'use strict';
// /you files a journal line under Today by the clock that wrote it. The journal is stamped with the store's clock
// (s.iso()); the page took "today" from the wall clock instead, so a line written at 23:59 UTC and read a moment after
// midnight (or with any store clock that is not the wall clock) went under the closed "Earlier days".
const assert = require('assert');
const { boot, done } = require('./helpers/boot');
(async () => {
    // Noon UTC on a day that is never the wall clock's: the store's day and the wall clock's day differ.
    let clock = Date.parse('2026-01-02T12:00:00Z');
    if (new Date().toISOString().slice(0, 10) === '2026-01-02') clock += 86400000;
    const day = new Date(clock).toISOString().slice(0, 10);
    const t = await boot({ now: () => clock });
    try {
        const user = t.network.addUser('lea');
        const actor = await t.ctx.day.ensure('user:' + user.subject);
        await t.ctx.day.saveGoal(actor.owner, { text: 'Find remote design roles', lane: 'custom' });
        const [goal] = await t.ctx.day.goals(actor.owner);
        const { s } = t.ctx;
        const line = async (id, text, at) => s.db.query('INSERT INTO actor_day_journal(id,actor_id,goal_id,owner,text,cost_usd,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [id, actor.id, goal.id, actor.owner, text, 0, at]);
        await line(s.newId('ajr'), 'Compared three remote design roles.', s.iso());
        await line(s.newId('ajr'), 'Read the job board yesterday.', new Date(clock - 86400000).toISOString());
        const todayOf = (html) => {
            const card = html.slice(html.indexOf('<section id="ay-today"'));
            const end = card.indexOf('</section>');
            const section = card.slice(0, end);
            const cut = section.indexOf('<details>');
            return { today: cut < 0 ? section : section.slice(0, cut), earlier: cut < 0 ? '' : section.slice(cut) };
        };
        const data = await t.ctx.day.pageData(actor.owner);
        assert.equal(data.today, day, 'the page data names the store clock’s day');
        const html = (await t.get('/you?fragment=1', { as: user })).text;
        const { today, earlier } = todayOf(html);
        assert.match(today, /Compared three remote design roles\./, 'a line written today is under Today');
        assert.doesNotMatch(earlier, /Compared three remote design roles\./, 'not under Earlier days');
        assert.match(earlier, /Read the job board yesterday\./, 'yesterday’s line is under Earlier days');
        assert.doesNotMatch(today, /Read the job board yesterday\./, 'and not under Today');

        // A moment after midnight UTC by the store's clock: the same line is yesterday's now.
        clock = Date.parse(day) + 86400000 + 1000;
        const after = todayOf((await t.get('/you?fragment=1', { as: user })).text);
        assert.doesNotMatch(after.today, /Compared three remote design roles\./, 'after midnight it leaves Today');
        assert.match(after.earlier, /Compared three remote design roles\./, 'and is under Earlier days');
    } finally { await t.close(); }
})().then(() => done()).catch(e => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
