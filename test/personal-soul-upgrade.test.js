'use strict';
/**
 * Item 81 (W8): prompts people can edit without losing upgrades. A stored soul that a newer SDK no longer
 * validates (its shape was legal when saved) must not vanish silently: the prompt keeps using the person's
 * instructions verbatim and never injects the unvalidated soul, while the prompt-layers view names the soul
 * layer with the reason — the person can see, and repair, what an upgrade stranded. A soul that still
 * validates renders exactly as before, and an agent with no soul has no soul layer.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');

const SAME = { 'sec-fetch-site': 'same-origin' };
const GOOD = {
    who: 'A dry, fast producer who keeps your stream on time',
    dials: { warmth: -1, play: 1, length: -2, edge: 1 },
    quirks: ['Counts down the last minute before you go live'],
    believes: ['Chat is the show too'],
    pushback: 'Says so once, plainly, with the reason.',
    never: ['Talks over a guest'],
    made_from: 'words',
};
const INSTRUCTIONS = 'Always end with the next stream date. Never volunteer prices.';

(async () => {
    const t = await boot();
    try {
        const alice = t.network.addUser('soul-upgrade-alice');
        const owner = `user:${alice.subject}`;
        const post = (path, json) => t.get(path, { as: alice, method: 'POST', json, headers: SAME });
        const made = await post('/api/v1/agents', { name: 'Juniper', instructions: INSTRUCTIONS, soul: GOOD });
        assert.strictEqual(made.status, 201, made.text);
        const id = made.json().id;

        await check('a soul that still validates is the first prompt block and layer, instructions untouched', async () => {
            const agent = await personal.get(t.ctx.s, owner, id);
            const layers = personal.promptLayers(agent, [], 'run me');
            assert.strictEqual(layers[0].name, 'soul');
            assert.ok(!layers[0].error, 'no error on a valid soul');
            assert.ok(layers[0].text.includes('dry, fast producer'), 'the soul renders');
            const person = layers.find((l) => l.name === 'person-instructions');
            assert.strictEqual(person.text, INSTRUCTIONS);
            assert.ok(personal.prompt(agent, [], 'run me').includes(INSTRUCTIONS));
        });

        await check('after an upgrade strands the stored soul: instructions verbatim, soul named with its error, nothing injected', async () => {
            // Simulate the upgrade: the stored shape no longer validates (a dial outside -2..2).
            await t.ctx.s.db.query('UPDATE actor_agents SET soul = $1::jsonb WHERE id = $2',
                [JSON.stringify({ who: 'A dry, fast producer', dials: { edge: 3 } }), id]);
            const agent = await personal.get(t.ctx.s, owner, id);
            const layers = personal.promptLayers(agent, [], 'run me');
            const soul = layers.find((l) => l.name === 'soul');
            assert.ok(soul, 'the soul layer is still there to be seen');
            assert.match(soul.error || '', /dials\.edge/, 'and it says why the soul no longer validates');
            assert.strictEqual(soul.text, '', 'no unvalidated soul text reaches a layer');
            const person = layers.find((l) => l.name === 'person-instructions');
            assert.strictEqual(person.text, INSTRUCTIONS, "the person's edits survive the upgrade byte for byte");
            const text = personal.prompt(agent, [], 'run me');
            assert.ok(text.includes(INSTRUCTIONS), 'the run prompt carries the instructions');
            assert.ok(!text.includes('dry, fast producer'), 'the stranded soul is not injected into the prompt');
            const view = await t.get(`/api/v1/agents/${id}?view=prompt-layers`, { as: alice });
            assert.strictEqual(view.status, 200, view.text);
            const seen = view.json().layers.find((l) => l.name === 'soul');
            assert.ok(seen && seen.error, 'the API prompt-layers view shows the stranded soul with its reason');
        });

        await check('an unparseable stored soul is named too, and no soul means no soul layer', async () => {
            // A legacy row can carry the soul as text (an old export shape parseSoul accepts as text):
            const legacy = { soul: 'not json{', instructions: INSTRUCTIONS, updated_at: '2026-01-01T00:00:00.000Z' };
            const soul = personal.promptLayers(legacy, [], 'run me').find((l) => l.name === 'soul');
            assert.ok(soul && soul.error, 'unparseable soul is named, not dropped');
            await t.ctx.s.db.query('UPDATE actor_agents SET soul = NULL WHERE id = $1', [id]);
            const bare = await personal.get(t.ctx.s, owner, id);
            assert.ok(!personal.promptLayers(bare, [], 'run me').some((l) => l.name === 'soul'), 'no soul, no layer (unchanged)');
        });

        await check('the ordinary GET names a stranded soul, unrelated edits still work, replacement must validate', async () => {
            await t.ctx.s.db.query('UPDATE actor_agents SET soul = $1::jsonb WHERE id = $2',
                [JSON.stringify({ who: 'A dry, fast producer', dials: { edge: 3 } }), id]);
            const ordinary = await t.get(`/api/v1/me/agents/${id}`, { as: alice });
            assert.strictEqual(ordinary.status, 200, ordinary.text);
            assert.match(ordinary.json().soul_error || '', /dials\.edge/, 'the ordinary GET carries soul_error, not just the layers view');

            // An instruction-only edit is not blocked by the stranded soul it inherits.
            const edited = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { instructions: 'End with the next stream date.' }, headers: SAME });
            assert.strictEqual(edited.status, 200, edited.text);
            assert.strictEqual(edited.json().instructions, 'End with the next stream date.');
            assert.match(edited.json().soul_error || '', /dials\.edge/, 'still stranded, still named');

            // Replacing it requires a validated soul; a valid one repairs the agent.
            const bad = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: { who: 'x', dials: { edge: 3 } } }, headers: SAME });
            assert.strictEqual(bad.status, 422, bad.text);
            const fixed = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: GOOD }, headers: SAME });
            assert.strictEqual(fixed.status, 200, fixed.text);
            assert.ok(!fixed.json().soul_error, 'the validated replacement clears the stranded mark');
            const agent = await personal.get(t.ctx.s, owner, id);
            assert.strictEqual(personal.promptLayers(agent, [], 'run me')[0].name, 'soul');
        });

        await check('blank and scalar legacy soul values are classified, not guessed', async () => {
            const layer = (soul) => personal.promptLayers({ soul, instructions: INSTRUCTIONS, updated_at: '2026-01-01T00:00:00.000Z' }, [], 'run me').find((l) => l.name === 'soul');
            assert.strictEqual(layer('   '), undefined, 'a blank string is no soul');
            assert.strictEqual(layer('null'), undefined, "the literal 'null' is no soul");
            assert.strictEqual(layer(null), undefined, 'null is no soul');
            assert.ok(layer(42) && layer(42).error, 'a bare number is named invalid, not treated as absent');
            assert.ok(layer(true) && layer(true).error, 'a bare boolean is named invalid');
            assert.ok(layer('not json{') && layer('not json{').error, 'unparseable text stays invalid');
        });

        await check('the SDK contacts API classifies and preserves a stranded soul exactly like /me/agents', async () => {
            const strand = { who: 'A dry, fast producer', dials: { edge: 3 } };
            await t.ctx.s.db.query('UPDATE actor_agents SET soul = $1::jsonb WHERE id = $2', [JSON.stringify(strand), id]);
            const list = await t.get('/api/v1/agents', { as: alice });
            const wired = (list.json().agents || []).find((a) => a.id === id);
            assert.ok(wired, 'the agent is in the contacts list');
            assert.match(wired.soul_error || '', /dials\.edge/, 'the contacts list names the stranded soul');
            assert.deepEqual(wired.soul, strand, 'the stored soul is preserved, not silently nulled');
            const detail = await t.get(`/api/v1/agents/${id}`, { as: alice });
            assert.match(detail.json().soul_error || '', /dials\.edge/, 'the contacts detail names it too');

            const renamed = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { name: 'Juniper Two' }, headers: SAME });
            assert.strictEqual(renamed.status, 200, renamed.text);
            assert.deepEqual((await personal.get(t.ctx.s, owner, id)).soul, strand, 'an unrelated edit preserves the stored soul verbatim');

            const malformed = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: 'not json{' }, headers: SAME });
            assert.strictEqual(malformed.status, 422, malformed.text);
            const badObject = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: { who: 'x', dials: { edge: 3 } } }, headers: SAME });
            assert.strictEqual(badObject.status, 422, badObject.text);

            const fixed = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: GOOD }, headers: SAME });
            assert.strictEqual(fixed.status, 200, fixed.text);
            assert.ok(!fixed.json().soul_error, 'a validated replacement clears the mark on the contacts API');
            const cleared = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: null }, headers: SAME });
            assert.strictEqual(cleared.status, 200, cleared.text);
            assert.strictEqual(cleared.json().soul, null, 'explicit clear removes the soul on the contacts API');

            const restored = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: GOOD }, headers: SAME });
            assert.strictEqual(restored.status, 200, restored.text);
            const clearedMe = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: null }, headers: SAME });
            assert.strictEqual(clearedMe.status, 200, clearedMe.text);
            assert.strictEqual(clearedMe.json().soul, null, 'explicit clear removes the soul on /me/agents too');
            assert.ok(!clearedMe.json().soul_error);
        });

        await check('unrelated contacts edits leave the stored soul untouched, even interleaved with a repair', async () => {
            // A legacy text-form soul: a JSON string whose content is JSON text (stranded dials).
            const legacyText = JSON.stringify({ who: 'A dry, fast producer', dials: { edge: 3 } });
            await t.ctx.s.db.query('UPDATE actor_agents SET soul = $1::jsonb WHERE id = $2', [JSON.stringify(legacyText), id]);
            const before = (await personal.get(t.ctx.s, owner, id)).soul;
            assert.strictEqual(typeof before, 'string', 'fixture: the stored soul is in legacy text form');

            const renamed = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { name: 'Renamed Once' }, headers: SAME });
            assert.strictEqual(renamed.status, 200, renamed.text);
            const after = (await personal.get(t.ctx.s, owner, id)).soul;
            assert.strictEqual(after, before, 'a name-only contacts edit does not rewrite/coerce the stored soul');

            // Interleave: repair through the person's own API, then another unrelated contacts edit.
            const repaired = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: GOOD }, headers: SAME });
            assert.strictEqual(repaired.status, 200, repaired.text);
            const instructed = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { instructions: 'Still end with the next stream date.' }, headers: SAME });
            assert.strictEqual(instructed.status, 200, instructed.text);
            assert.deepEqual((await personal.get(t.ctx.s, owner, id)).soul, GOOD, 'the interleaved repair was not undone by the later unrelated edit');
        });

        await check('only JSON null clears a soul: blank text and the text "null" are refused on every write, never erase', async () => {
            const stored = async () => t.ctx.s.db.maybe('SELECT soul, jsonb_typeof(soul) AS kind FROM actor_agents WHERE id = $1', [id]);
            const set = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: GOOD }, headers: SAME });
            assert.strictEqual(set.status, 200, set.text);
            for (const empty of ['', '   ', 'null', ' null ']) {
                const me = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: empty }, headers: SAME });
                assert.strictEqual(me.status, 422, `/me/agents refuses soul ${JSON.stringify(empty)}: ${me.text}`);
                const contact = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: empty }, headers: SAME });
                assert.strictEqual(contact.status, 422, `contacts refuses soul ${JSON.stringify(empty)}: ${contact.text}`);
                const row = await stored();
                assert.strictEqual(row.kind, 'object', `the valid soul is still stored after ${JSON.stringify(empty)}`);
                assert.deepEqual(row.soul, GOOD);
            }
            for (const scalar of [42, true, [], '42', '[]']) {
                const me = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: scalar }, headers: SAME });
                assert.strictEqual(me.status, 422, `/me/agents refuses soul ${JSON.stringify(scalar)}`);
                const contact = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: scalar }, headers: SAME });
                assert.strictEqual(contact.status, 422, `contacts refuses soul ${JSON.stringify(scalar)}`);
            }
            assert.deepEqual((await stored()).soul, GOOD, 'no refused write touched the soul');

            // A new agent with a blank soul is refused too, on both APIs, rather than stored as a jsonb string.
            for (const empty of ['', 'null']) {
                const me = await post('/api/v1/me/agents', { name: 'Blank', instructions: INSTRUCTIONS, soul: empty });
                assert.strictEqual(me.status, 422, me.text);
                const contact = await post('/api/v1/agents', { name: 'Blank', soul: empty });
                assert.strictEqual(contact.status, 422, contact.text);
            }
            assert.strictEqual(Number(await t.ctx.s.db.value("SELECT count(*) FROM actor_agents WHERE owner = $1 AND jsonb_typeof(soul) = 'string'", [owner])), 0,
                'no soul is ever persisted as a string the API would report as null');

            // JSON null clears: what the API reports is what is stored.
            const cleared = await t.get(`/api/v1/agents/${id}`, { as: alice, method: 'PATCH', json: { soul: null }, headers: SAME });
            assert.strictEqual(cleared.status, 200, cleared.text);
            assert.strictEqual(cleared.json().soul, null);
            assert.strictEqual((await stored()).soul, null, 'the column is SQL NULL, not a stored string');
        });

        await check('renaming your first agent through /me/agents or Settings renames your Actor too, stranded soul or not', async () => {
            await t.get('/api/v1/agents', { as: alice });   // makes the first agent (Vibe)
            const ensured = await t.get('/api/v1/me/actor', { as: alice });
            assert.strictEqual(ensured.status, 200, ensured.text);
            const vibe = await t.ctx.s.db.maybe('SELECT * FROM actor_agents WHERE owner = $1 AND is_vibe', [owner]);
            assert.ok(vibe, 'fixture: the first agent exists');
            await t.ctx.s.db.query('UPDATE actor_agents SET soul = $1::jsonb WHERE id = $2',
                [JSON.stringify({ who: 'A dry, fast producer', dials: { edge: 3 } }), vibe.id]);
            const actorName = async () => t.ctx.s.db.value('SELECT name FROM actors WHERE owner = $1', [owner]);

            const viaApi = await t.get(`/api/v1/me/agents/${vibe.id}`, { as: alice, method: 'PATCH', json: { name: 'Wren' }, headers: SAME });
            assert.strictEqual(viaApi.status, 200, viaApi.text);
            assert.strictEqual(viaApi.json().name, 'Wren');
            assert.strictEqual(await actorName(), 'Wren', 'the personal API keeps the Actor name in sync');

            const viaSettings = await t.get(`/me/agents/${vibe.id}/edit`, { as: alice, method: 'POST', headers: SAME, form: {
                name: 'Fern', instructions: vibe.instructions, mode: vibe.mode, budget_per_run_usd: String(vibe.budget_per_run_usd),
                daily_runs_max: String(vibe.daily_runs_max), schedule: 'off', status: 'active' } });
            assert.strictEqual(viaSettings.status, 303, viaSettings.text);
            const after = await t.ctx.s.db.maybe('SELECT name FROM actor_agents WHERE id = $1', [vibe.id]);
            assert.strictEqual(after.name, 'Fern');
            assert.strictEqual(await actorName(), 'Fern', 'Settings keeps the Actor name in sync');

            // Another agent's rename leaves the Actor alone.
            const other = await t.get(`/api/v1/me/agents/${id}`, { as: alice, method: 'PATCH', json: { name: 'Juniper Three' }, headers: SAME });
            assert.strictEqual(other.status, 200, other.text);
            assert.strictEqual(await actorName(), 'Fern');
        });

        await check('canonical-name-and-overlapping-edit-orders: both records keep the one committed, trimmed name', async () => {
            const contacts = require('../server/agents/contacts');
            const { s } = t.ctx;
            const vibe = await s.db.maybe('SELECT * FROM actor_agents WHERE owner = $1 AND is_vibe', [owner]);
            const names = async () => ({
                agent: await s.db.value('SELECT name FROM actor_agents WHERE id = $1', [vibe.id]),
                actor: await s.db.value('SELECT name FROM actors WHERE owner = $1', [owner]),
            });
            const edits = {
                personal: (name) => personal.update(s, t.config, owner, vibe.id, { name }),
                contacts: (name) => contacts.update(s, t.config, owner, vibe.id, { name }),
            };

            // Overlapping Fern→Wren→Fern edits, in both start orders, on each API and across the two: whichever
            // commits last names both records (the second edit's name equals the name both edits first read).
            for (const [first, second] of [['personal', 'personal'], ['contacts', 'contacts'], ['personal', 'contacts'], ['contacts', 'personal']]) {
                for (const [x, y] of [['Wren', 'Fern'], ['Fern', 'Wren']]) {
                    await s.db.query('UPDATE actor_agents SET name = $2 WHERE id = $1', [vibe.id, 'Fern']);
                    await s.db.query('UPDATE actors SET name = $2 WHERE owner = $1', [owner, 'Fern']);
                    const [a, b] = await Promise.all([edits[first](x), edits[second](y)]);
                    assert.ok(a && a.row && b && b.row, `${first}/${second} Fern→${x}→${y}: both edits succeed`);
                    const now = await names();
                    assert.ok([x, y].includes(now.agent), `${first}/${second} Fern→${x}→${y}: the agent has a committed name (${now.agent})`);
                    assert.strictEqual(now.actor, now.agent, `${first}/${second} Fern→${x}→${y}: the Actor has the agent's committed name`);
                }
            }

            // A padded name is stored canonical (trimmed) on the agent and on the Actor, on every path.
            const me = await t.get(`/api/v1/me/agents/${vibe.id}`, { as: alice, method: 'PATCH', json: { name: '  Wren  ' }, headers: SAME });
            assert.strictEqual(me.status, 200, me.text);
            assert.strictEqual(me.json().name, 'Wren', '/me/agents reports the trimmed name');
            assert.deepEqual(await names(), { agent: 'Wren', actor: 'Wren' }, '/me/agents: padded name canonical in both records');
            const contact = await t.get(`/api/v1/agents/${vibe.id}`, { as: alice, method: 'PATCH', json: { name: ' Fern ' }, headers: SAME });
            assert.strictEqual(contact.status, 200, contact.text);
            assert.strictEqual(contact.json().name, 'Fern', 'the contacts API reports the trimmed name');
            assert.deepEqual(await names(), { agent: 'Fern', actor: 'Fern' }, 'contacts: padded name canonical in both records');
            const settings = await t.get(`/me/agents/${vibe.id}/edit`, { as: alice, method: 'POST', headers: SAME, form: {
                name: ' Wren\t', instructions: vibe.instructions, mode: vibe.mode, budget_per_run_usd: String(vibe.budget_per_run_usd),
                daily_runs_max: String(vibe.daily_runs_max), schedule: 'off', status: 'active' } });
            assert.strictEqual(settings.status, 303, settings.text);
            assert.deepEqual(await names(), { agent: 'Wren', actor: 'Wren' }, 'Settings: padded name canonical in both records');
            // The same name padded again changes nothing, and an earlier split heals on the next rename.
            await t.get(`/api/v1/me/agents/${vibe.id}`, { as: alice, method: 'PATCH', json: { name: 'Wren ' }, headers: SAME });
            assert.deepEqual(await names(), { agent: 'Wren', actor: 'Wren' });
            await s.db.query('UPDATE actors SET name = $2 WHERE owner = $1', [owner, 'Stale']);
            await t.get(`/api/v1/agents/${vibe.id}`, { as: alice, method: 'PATCH', json: { name: ' Wren' }, headers: SAME });
            assert.deepEqual(await names(), { agent: 'Wren', actor: 'Wren' }, 'a rename to the stored name still writes the Actor');

            // Overlapping padded edits converge on one trimmed name too.
            await Promise.all([edits.personal('  Fern'), edits.contacts('Wren\t')]);
            const padded = await names();
            assert.ok(['Fern', 'Wren'].includes(padded.agent), `overlapping padded edits leave a trimmed name (${JSON.stringify(padded.agent)})`);
            assert.strictEqual(padded.actor, padded.agent, 'overlapping padded edits: the Actor has the agent\'s committed name');
        });
    } finally {
        await t.close();
    }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
