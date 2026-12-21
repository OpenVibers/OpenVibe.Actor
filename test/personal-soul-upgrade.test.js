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
    } finally {
        await t.close();
    }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
