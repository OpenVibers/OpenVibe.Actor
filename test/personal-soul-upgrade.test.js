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
    } finally {
        await t.close();
    }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
