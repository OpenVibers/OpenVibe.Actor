'use strict';
/**
 * One version, start to end (plan 254): an Expert's page at ?version=N shows that published version with its own grade,
 * and Try it, Install and Remix carry N. A version published after the page was read, one that asks for more, is not
 * what the person installs or copies: they get the version whose asks they said yes to.
 *   node test/expert-pinned.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const { pinOf } = require('../server/http/expert-pages');

const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const ID = 'bp_stream_producer';
const WIDER = 'hands:ov:media.clip.create';

(async () => {
    await check('a version is a whole number from 1; anything else means the latest', async () => {
        assert.deepStrictEqual(['1', '12', 3].map(pinOf), [1, 12, 3]);
        assert.deepStrictEqual(['0', '-1', '1.5', 'x', '', null, undefined, '1234567'].map(pinOf), [null, null, null, null, null, null, null, null]);
    });

    const t = await boot();
    const s = t.ctx.s;
    try {
        // Version 1 is checked (4 of 5); version 2 then asks for one thing more: it makes clips of the stream.
        const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
        assert.strictEqual(v1.version, 1);
        await s.db.query(`INSERT INTO expert_checks (blueprint_id, version, example, ask, good, answer, score, level, model, cost_usd)
            VALUES ($1, 1, 0, 'ask', 'good', 'A run of show.', 4, 'Good', 'test', 0)`, [ID]);
        const next = { ...v1, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } };
        await blueprints.saveDraft(s, 'service:actor', ID, next);
        const pub = await blueprints.publish(s, 'service:actor', ID);
        assert.strictEqual(pub.doc.version, 2);

        await check('the page of version 1: its grade, an older-version note, and Try, Install and Remix carry 1', async () => {
            const r = await t.get(`/experts/${ID}?version=1`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.match(r.text, /version 1 · MIT/);
            assert.match(r.text, /Checked on these: 4\.0 of 5/, 'the grade of the version shown');
            assert.match(r.text, /An older version\. Try it, Install and Remix use this one\./);
            assert.ok(r.text.includes(`href="/experts/${ID}/install?version=1"`));
            assert.ok(!r.text.includes('Makes clips of your stream'), 'version 1 asks for no clips');
            const pins = r.text.match(/<input type="hidden" name="version" value="1">/g) || [];
            assert.ok(pins.length >= 3, `Try it, each starter and Remix carry the version (${pins.length})`);
            assert.ok(!r.text.includes('name="version" value="2"'));
        });

        await check('the page without a version: the newest, which has no grade yet and asks for clips', async () => {
            const r = await t.get(`/experts/${ID}`);
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /version 2 · MIT/);
            assert.ok(!/Checked on these/.test(r.text), 'a grade belongs to the version it was measured on');
            assert.ok(!r.text.includes('An older version'));
            assert.ok(r.text.includes('Makes clips of your stream'));
            assert.ok(r.text.includes(`href="/experts/${ID}/install?version=2"`));
            assert.strictEqual((await t.get(`/experts/${ID}?version=9`)).status, 404, 'no such version');
        });

        const ada = t.network.addUser('pinned-ada');
        await check('install version 1: its asks on the screen, and the agent is version 1 without the wider ask', async () => {
            const screen = await t.get(`/experts/${ID}/install?version=1`, { as: ada });
            assert.strictEqual(screen.status, 200, screen.text.slice(0, 300));
            assert.ok(screen.text.includes('name="version" value="1"') && screen.text.includes('Version 1'));
            assert.ok(!screen.text.includes('Makes clips of your stream'));
            const yes = await t.get(`/experts/${ID}/install`, { as: ada, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'ada', agreed: 'all' } });
            assert.strictEqual(yes.status, 303, yes.text.slice(0, 400));
            const row = await s.db.one('SELECT version, agreed FROM agent_installs WHERE owner = $1', [`user:${ada.subject}`]);
            const agreed = typeof row.agreed === 'string' ? JSON.parse(row.agreed) : row.agreed;
            assert.strictEqual(Number(row.version), 1, 'the version the screen showed, not the one published since');
            assert.ok(!agreed.includes(WIDER), 'a yes to version 1 is no yes to what version 2 adds');
        });

        const bo = t.network.addUser('pinned-bo');
        await check('remix version 1: the copy credits version 1 and holds its hands', async () => {
            const r = await t.get(`/experts/${ID}/remix`, { as: bo, method: 'POST', headers: SAME, form: { version: '1' } });
            assert.strictEqual(r.status, 303, r.text.slice(0, 300));
            const made = await s.db.one('SELECT forked_from, draft FROM agent_blueprints WHERE owner = $1', [`user:${bo.subject}`]);
            assert.strictEqual(made.forked_from, `${ID}@1`);
            const draft = typeof made.draft === 'string' ? JSON.parse(made.draft) : made.draft;
            assert.ok(!draft.hands.tools.some((x) => x.tool === 'ov:media.clip.create'));
        });

        await check('try version 1: a trial of version 1, never one kept from the newest', async () => {
            const newest = await blueprints.trial(s, t.ctx.config, `user:${bo.subject}`, ID, {});
            const old = await blueprints.trial(s, t.ctx.config, `user:${bo.subject}`, ID, { version: 1 });
            assert.notStrictEqual(old.agent.id, newest.agent.id);
            assert.strictEqual(old.reused, false);
            assert.deepStrictEqual([newest.agent.trial_of, old.agent.trial_of], [`${ID}@2`, `${ID}@1`]);
            const again = await blueprints.trial(s, t.ctx.config, `user:${bo.subject}`, ID, {});
            assert.strictEqual(again.agent.id, newest.agent.id, 'the newest still reuses its own trial');
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
