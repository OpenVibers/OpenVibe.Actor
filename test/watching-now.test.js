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

        // The tool call alone still journals its input (long-standing behaviour) ...
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_call', tool: 'computer_browser', input: 'dev_1: read' });
        assert.equal(await looking(), 'dev_1: read');
        const afterCall = await rows();

        // ... and the result replaces it with the page's own name.
        const pageResult = { kind: 'output', step: 'tool_result', tool: 'computer_browser',
            ui_sources: [{ title: 'My Post', url: 'https://blog.example/@ada/my-post' }] };
        await t.ctx.day.event(id, pageResult);
        assert.equal(await looking(), 'My Post', 'the Now card names the post, not the tool input');
        assert.equal(await rows(), afterCall + 1, 'the named result is one journal step');

        await t.ctx.day.event(id, pageResult);
        assert.equal(await rows(), afterCall + 1, 'the same name again adds no row');
        assert.equal(await looking(), 'My Post');

        // An error names nothing.
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_browser', is_error: true,
            ui_sources: [{ title: 'Should Not Show', url: 'https://blog.example/@ada/my-post' }] });
        assert.equal(await looking(), 'My Post');
        assert.equal(await rows(), afterCall + 1);

        // A file result names the file.
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_read',
            ui_sources: [{ title: 'notes.txt', url: '/home/ada/notes.txt' }] });
        assert.equal(await looking(), 'notes.txt');

        // The person's own page shows the line; another person's Now does not.
        const page = await t.get('/you', { as: bea });
        assert.equal(page.status, 200, page.text);
        assert.match(page.text, /ay-looking/);
        assert.match(page.text, /notes\.txt/);
        assert.equal((await t.ctx.day.now('user:' + other.subject)).now.looking_at, null, 'looking-at is the owner\'s own');

        await api(bea, '/asks/' + (await t.ctx.day.asks(owner))[0].id + '/answer', { text: 'Berlin' });
        const end = await t.waitFor(id, ['succeeded'], 60000);
        assert.equal(end.state, 'succeeded', end.error_detail);
        console.log('watching now: named page, file, dedup, error and privacy');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
