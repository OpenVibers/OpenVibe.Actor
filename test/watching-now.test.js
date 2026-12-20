'use strict';
// Item 16: the Now card's "looking at" line names the thing itself — the page
// title, the post, the file, the window — from the tool result, not the raw
// tool input. A result that names nothing new adds no journal row, an error
// names nothing, and another person's Now never shows it.
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}
(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '0' } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const owner = 'user:' + bea.subject;
        await api(bea);
        const saved = await api(bea, '/goals', { text: 'Research a useful topic', lane: 'brief_me' });
        assert.equal(saved.status, 201, saved.text);
        await api(bea, '/tell', { text: 'Focus on the cost of living.' });
        await api(bea, '/resume', {});
        t.config.loop.selfReflections = 0;
        t.providers.reset(); t.providers.state.smart = 'tool';
        t.providers.state.script = [{ content: 'I need your preferred city.', tool_calls: [{ id: 'ask_1', type: 'function', function: {
            name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?', options: ['Paris', 'Berlin'] }),
        } }] }];
        const ids = await t.ctx.day.tick();
        assert.equal(ids.length, 1, 'a due goal starts');
        const id = ids[0];
        await until(async () => (await t.ctx.day.asks(owner))[0]);
        // Only looking-at rows count: the parked ask's own text/notification rows land on their own timing.
        const rows = async () => (await t.ctx.s.db.maybe('SELECT count(*)::int AS n FROM actor_day_journal WHERE task_id=$1 AND looking_at IS NOT NULL', [id])).n;
        const looking = async () => (await t.ctx.day.now(owner)).now.looking_at;

        // The call alone journals nothing: one look is one step, taken on its result.
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_call', tool: 'computer_browser', input: 'dev_1: read' });
        assert.equal(await looking(), null);
        assert.equal(await rows(), 0);

        const pageResult = { kind: 'output', step: 'tool_result', tool: 'computer_browser',
            watching: { surface: 'page', label: 'My Post', detail: 'blog.example' } };
        await t.ctx.day.event(id, pageResult);
        assert.equal(await looking(), 'My Post', 'the Now card names the post, not the tool input');
        assert.equal(await rows(), 1, 'the named result is the one journal step');

        await t.ctx.day.event(id, pageResult);
        assert.equal(await rows(), 1, 'the same name again adds no row');
        await Promise.all([t.ctx.day.event(id, pageResult), t.ctx.day.event(id, pageResult)]);
        assert.equal(await rows(), 1, 'overlapping repeats add no row either');
        assert.equal(await looking(), 'My Post');

        // An error names nothing.
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_browser', is_error: true,
            ui_sources: [{ title: 'Should Not Show', url: 'https://blog.example/@ada/my-post' }] });
        assert.equal(await looking(), 'My Post');
        assert.equal(await rows(), 1);

        // No title: the address only, without its query or fragment (those carry tokens).
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_browser',
            ui_sources: [{ title: '', url: 'https://blog.example/@ada/other-post?token=secret#frag' }] });
        assert.equal(await looking(), 'https://blog.example/@ada/other-post');
        assert.equal(await rows(), 2);

        // A file result names the file by name only (no machine path is stored).
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_read',
            watching: { surface: 'file', label: 'notes.txt', detail: '' } });
        assert.equal(await looking(), 'notes.txt');
        assert.equal(await rows(), 3);

        // A screen look is one step: the result folds its window name into the picture's row.
        const shot = { kind: 'image', name: 'screen-1.webp', mime: 'image/webp', url: 'https://actor.test/screen-1.webp' };
        await t.ctx.day.screen(id, shot, 'what is on screen?');
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_screen',
            artifacts: [shot], watching: { surface: 'window', label: 'Editor — notes.txt', detail: '' } });
        const screenRows = await t.ctx.s.db.many("SELECT * FROM actor_day_journal WHERE task_id=$1 AND thumbnail->>'url'=$2", [id, shot.url]);
        assert.equal(screenRows.length, 1, 'one row per screen picture');
        assert.equal(screenRows[0].looking_at, 'Editor — notes.txt', 'the window name replaces the question');
        assert.equal(await looking(), 'Editor — notes.txt');

        // The person's own page shows the line; another person's Now does not.
        const page = await t.get('/you', { as: bea });
        assert.equal(page.status, 200, page.text);
        assert.match(page.text, /ay-looking/);
        assert.match(page.text, /Editor — notes\.txt/);
        assert.equal((await t.ctx.day.now('user:' + other.subject)).now.looking_at, null, 'looking-at is the owner\'s own');

        // End by pausing (cancels the parked run): the named steps stay in the owner's journal.
        await api(bea, '/pause', {});
        const kept = (await t.ctx.day.journalPage(owner, '', 10)).find((j) => j.looking_at === 'Editor — notes.txt');
        assert.ok(kept, 'the named step is kept after pause');
        console.log('watching now: named page, file, window, dedup, stripped address, privacy');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
