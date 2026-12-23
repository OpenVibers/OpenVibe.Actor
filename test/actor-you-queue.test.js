'use strict';
// Plan 55, steer/queue on /you: what you told your Actor that it has not read yet is a numbered list in the order its
// next step reads it, each with Remove. Removing is only for an unread message, twice is refused, someone else's is
// unknown, and a message removed while a run is being started never reaches that run.
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '0' } });
    try {
        const user = t.network.addUser('you'), other = t.network.addUser('other');
        const api = (path = '', json, method, as = user) => t.get('/api/v1/me/actor' + path, { as, json, method, headers: SAME });
        await api();
        const told = [];
        for (const text of ['First, check the inbox', 'Second, skip the newsletters', 'Third, reply to Sam']) {
            const r = await api('/tell', { text, attachments: text.startsWith('Third') ? [{ name: 'sam.txt', text: 'Be brief.' }] : [] });
            assert.equal(r.status, 201, r.text);
            told.push(r.json());
        }
        // The list, numbered in reading order, each with its own Remove; the "You told it" thread does not repeat them.
        let page = (await api('/page')).json();
        assert.deepEqual(page.queue.map(m => m.text), told.map(m => m.text));
        let html = (await t.get('/you', { as: user })).text;
        assert.match(html, /id="ay-queue"/);
        const items = [...html.matchAll(/<li data-message="([^"]+)"><span class="ay-queue-n" aria-hidden="true">(\d+)<\/span><p>([^<]*)/g)];
        assert.deepEqual(items.map(m => [m[1], m[2], m[3].trim()]), told.map((m, i) => [m.id, String(i + 1), m.text]));
        for (const m of told) assert.match(html, new RegExp('data-unqueue="' + m.id + '" aria-label="Remove message \\d">Remove</button>'));
        assert.match(html, /1 file<\/small>/);
        assert.match(html, /<section id="ay-tell"[^>]* hidden>/, 'unread messages are in the list, not twice on the page');

        // Someone else cannot remove (or learn about) your message.
        let r = await api('/messages/' + told[0].id, undefined, 'DELETE', other);
        assert.equal(r.status, 404, r.text);
        // Remove the middle one: the rest close up, numbered again.
        r = await api('/messages/' + told[1].id, undefined, 'DELETE');
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(r.json(), { removed: told[1].id });
        r = await api('/messages/' + told[1].id, undefined, 'DELETE');
        assert.equal(r.status, 404, 'a second press removes nothing');
        assert.equal(r.json().code, 'actor.day.message_not_found');
        html = (await t.get('/you', { as: user })).text;
        assert.deepEqual([...html.matchAll(/<li data-message="([^"]+)"><span class="ay-queue-n" aria-hidden="true">(\d+)/g)].map(m => [m[1], m[2]]), [[told[0].id, '1'], [told[2].id, '2']]);
        assert.doesNotMatch(html, /Second, skip the newsletters/);

        // A run is being started: it has read the queue, then the person removes one before the task is written. The run
        // must not carry the removed words; the next try starts without them and reads the rest.
        const g = (await api('/goals', { text: 'Keep my inbox clear', lane: 'inbox_zero' })).json();
        assert.ok(g.id);
        assert.equal((await api('/resume', {})).status, 200);
        const owner = 'user:' + user.subject;
        const many = t.ctx.s.db.many;
        let raced = false;
        t.ctx.s.db.many = async function (sql, params) {
            const rows = await many.call(this, sql, params);
            if (!raced && /FROM actor_day_messages WHERE actor_id=\$1 AND task_id IS NULL/.test(sql)) {
                raced = true;
                await t.ctx.day.unqueue(owner, told[0].id);
            }
            return rows;
        };
        try { await api('/do-now', { goal: g.id }); } finally { t.ctx.s.db.many = many; }
        assert.ok(raced, 'the run read the queue');
        const carried = await t.ctx.s.db.many('SELECT id FROM tasks WHERE requester=$1 AND task LIKE $2', [owner, '%First, check the inbox%']);
        assert.equal(carried.length, 0, 'a removed message never reaches a run');
        await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(Date.now() - 1000).toISOString()]);
        await t.ctx.s.db.query('UPDATE actor_day_goals SET next_due_at=$2,do_now=true WHERE id=$1', [g.id, new Date(Date.now() - 1000).toISOString()]);
        await t.ctx.day.tick();
        const task = await t.ctx.s.db.maybe('SELECT t.id,t.task FROM actors a JOIN tasks t ON t.id=a.active_task WHERE a.owner=$1', [owner]);
        assert.ok(task, 'the next try starts');
        assert.match(task.task, /Third, reply to Sam/);
        assert.doesNotMatch(task.task, /First, check the inbox/);
        // Read now: it leaves the list and cannot be taken back.
        assert.deepEqual((await api('/page')).json().queue, []);
        r = await api('/messages/' + told[2].id, undefined, 'DELETE');
        assert.equal(r.status, 409, r.text);
        assert.equal(r.json().code, 'actor.day.message_read');
        assert.doesNotMatch((await t.get('/you', { as: user })).text, /id="ay-queue"/);
        await api('/pause', {});
    } finally { await t.close(); }
})().then(() => done()).catch(e => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
