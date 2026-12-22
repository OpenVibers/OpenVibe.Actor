'use strict';
// Plan item 56 (agent onboarding previews): each preset under "Add an agent" shows a sample, one ask and the kind of
// answer it gives, before the person adds it. Looking must not add the agent, attach a computer, grant an app or run
// anything: the sample is a <details> outside the card's create form, and the API carries it as data.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { esc } = require('../server/render/html');
const contacts = require('../server/agents/contacts');

(async () => {
    const t = await boot();
    try {
        const a = t.network.addUser('peek-a');
        const owner = `user:${a.subject}`;

        await check('GET /api/v1/agents/presets: every preset carries a sample ask and result, as a copy', async () => {
            const r = await t.get('/api/v1/agents/presets');
            assert.strictEqual(r.status, 200, r.text);
            const presets = r.json().presets;
            assert.strictEqual(presets.length, contacts.PRESETS.length);
            for (const p of presets) {
                assert.ok(p.sample && typeof p.sample.ask === 'string' && p.sample.ask.length > 10, `${p.id} has no sample ask`);
                assert.ok(typeof p.sample.result === 'string' && p.sample.result.length > 40, `${p.id} has no sample result`);
            }
            const copy = contacts.presets().presets[0];
            copy.sample.result = 'changed';
            assert.notStrictEqual(contacts.PRESETS[0].sample.result, 'changed', 'presets() hands out a copy');
        });

        await check('Your agents: each preset card has its sample folded under it, outside the create form', async () => {
            const page = await t.get('/me/agents', { as: a });
            assert.strictEqual(page.status, 200, page.text);
            const list = /<ul class="ac-presets">([\s\S]*?)<\/ul>/.exec(page.text);
            assert.ok(list, 'the preset list');
            const items = list[1].split('<li>').slice(1);
            assert.strictEqual(items.length, contacts.PRESETS.length);
            contacts.PRESETS.forEach((p, i) => {
                const item = items[i];
                assert.ok(item.includes(`name="preset" value="${p.id}"`), `${p.id} is card ${i + 1}`);
                const peek = /<details class="ac-peek">([\s\S]*?)<\/details>/.exec(item);
                assert.ok(peek, `${p.id} has a sample`);
                assert.ok(peek[1].includes(String(esc(p.sample.ask))), `${p.id}: the ask`);
                assert.ok(peek[1].includes(String(esc(p.sample.result))), `${p.id}: the result`);
                assert.match(peek[1], /<summary>See an example<span class="sr-only"> from [^<]+<\/span><\/summary>/);
                assert.match(peek[1], /An example, not a real run/);
                const form = /<form[\s\S]*?<\/form>/.exec(item)[0];
                assert.ok(!form.includes('ac-peek'), `${p.id}: the sample is not inside the form that adds it`);
                assert.ok(item.indexOf('</form>') < item.indexOf('<details'), `${p.id}: the sample comes after the form`);
            });
        });

        await check('looking adds nothing: no preset agent, no computer, no app, no task, no routine', async () => {
            await t.get('/me/agents', { as: a });
            await t.get('/api/v1/agents/presets', { as: a });
            const rows = await t.ctx.s.db.many('SELECT preset, computer, apps, is_vibe FROM actor_agents WHERE owner = $1', [owner]);
            assert.strictEqual(rows.length, 1, 'only the first agent, made on the first visit');
            assert.strictEqual(rows[0].is_vibe, true);
            assert.strictEqual(rows[0].preset, null);
            assert.strictEqual(rows[0].computer, null, 'no computer attached');
            assert.deepStrictEqual(typeof rows[0].apps === 'string' ? JSON.parse(rows[0].apps) : rows[0].apps, [], 'no app granted');
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*) FROM tasks WHERE requester = $1', [owner])), 0, 'nothing ran');
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*) FROM actor_triggers WHERE owner = $1', [owner])), 0, 'no routine');
        });

        await check('adding from a preset still works, and the sample is not copied into the agent', async () => {
            const page = await t.get('/me/agents', { as: a });
            const csrf = (/name="_csrf" value="([^"]+)"/.exec(page.text) || [])[1];
            const made = await t.get('/me/agents/preset', { as: a, form: { preset: 'inbox', ...(csrf ? { _csrf: csrf } : {}) }, headers: { 'sec-fetch-site': 'same-origin' } });
            assert.strictEqual(made.status, 303, made.text);
            const row = await t.ctx.s.db.maybe('SELECT * FROM actor_agents WHERE owner = $1 AND preset = $2', [owner, 'inbox']);
            assert.ok(row, 'the Inbox agent');
            assert.ok(!JSON.stringify(row).includes(contacts.PRESETS.find((p) => p.id === 'inbox').sample.result.slice(0, 30)), 'no sample in the row');
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
