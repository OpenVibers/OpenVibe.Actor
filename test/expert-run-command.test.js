'use strict';
/**
 * Run it on your computer (plan 254): with ACTOR_EXPERT_RUN_COMMAND=1 an Expert's page shows the copyable
 * `openvibe-agent run bp_x@N` for the version on the page, on openvibe.actor and openvibe.expert; never one published
 * since, never a retired one. The gallery API the command reads says a retired version is retired. Off by default.
 *   node test/expert-run-command.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const configLib = require('../server/config');
const blueprints = require('../server/agents/blueprints');

const ID = 'bp_stream_producer';
const EXPERT = { host: 'openvibe.expert', 'x-forwarded-host': 'openvibe.expert' };
const commandsIn = (text) => [...text.matchAll(/openvibe-agent run (bp_[A-Za-z0-9_-]+@\d+)/g)].map((m) => m[1]);

(async () => {
    await check('the switch is off unless ACTOR_EXPERT_RUN_COMMAND=1', async () => {
        assert.strictEqual(configLib.load({}).expert.runCommand, false);
        assert.strictEqual(configLib.load({ ACTOR_EXPERT_RUN_COMMAND: 'true' }).expert.runCommand, false);
        assert.strictEqual(configLib.load({ ACTOR_EXPERT_RUN_COMMAND: '1' }).expert.runCommand, true);
    });

    const t = await boot({ env: { EXPERT_OAUTH_CLIENT_SECRET: 'expert-secret', ACTOR_EXPERT_RUN_COMMAND: '1' } });
    const s = t.ctx.s;
    try {
        await check('switched off, the page shows no command and loads no copy script', async () => {
            t.ctx.config.expert.runCommand = false;
            try {
                const r = await t.get(`/experts/${ID}`);
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
                assert.deepStrictEqual(commandsIn(r.text), []);
                assert.ok(!r.text.includes('Run it on your computer') && !r.text.includes('kit-web.js'));
            } finally { t.ctx.config.expert.runCommand = true; }
        });

        await check('the page shows the command for its version, with a Copy button the kit wires', async () => {
            const r = await t.get(`/experts/${ID}`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.deepStrictEqual(commandsIn(r.text), [`${ID}@1`]);
            assert.match(r.text, /Run it on your computer/);
            assert.match(r.text, /Version 1, exactly, with the OpenVibe SDK/);
            assert.match(r.text, /data-ovk-copy="#ex-run-cmd"[^>]*aria-label="Copy the command"/);
            assert.match(r.text, /<pre tabindex="0" id="ex-run-cmd"><code>openvibe-agent run bp_stream_producer@1<\/code><\/pre>/);
            assert.match(r.text, /<script src="[^"]*kit-web\.js[^"]*" defer>/);
        });

        // Version 2 is published after a person opened version 1's page.
        const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
        await blueprints.saveDraft(s, 'service:actor', ID, { ...v1, summary: `${v1.summary} Now with more.` });
        assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);

        await check('an older version\'s page runs that version, not the newest', async () => {
            const old = await t.get(`/experts/${ID}?version=1`);
            assert.deepStrictEqual(commandsIn(old.text), [`${ID}@1`]);
            assert.match(old.text, /Version 1, exactly/);
            const newest = await t.get(`/experts/${ID}`);
            assert.deepStrictEqual(commandsIn(newest.text), [`${ID}@2`]);
        });

        await check('on openvibe.expert the same page names the same version', async () => {
            const r = await t.get(`/${ID}?version=1`, { headers: EXPERT });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.deepStrictEqual(commandsIn(r.text), [`${ID}@1`]);
        });

        await check('what the command reads: the gallery API answers that id at that version, published', async () => {
            const r = await t.get(`/api/v1/gallery/${ID}?version=1`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            const doc = r.json().blueprint;
            assert.deepStrictEqual([doc.id, doc.version, doc.state], [ID, 1, 'published']);
        });

        // Version 1 stops taking new runs (agents.blueprint@1: retired, no new installs).
        await s.db.query("UPDATE agent_blueprint_versions SET state = 'retired' WHERE blueprint_id = $1 AND version = 1", [ID]);

        await check('a retired version\'s page shows no command; the newest still does', async () => {
            const old = await t.get(`/experts/${ID}?version=1`);
            assert.strictEqual(old.status, 200);
            assert.deepStrictEqual(commandsIn(old.text), []);
            assert.ok(!old.text.includes('kit-web.js'));
            assert.deepStrictEqual(commandsIn((await t.get(`/experts/${ID}`)).text), [`${ID}@2`]);
        });

        await check('the gallery API says a retired version is retired, so the SDK refuses it a run', async () => {
            const old = (await t.get(`/api/v1/gallery/${ID}?version=1`)).json().blueprint;
            assert.deepStrictEqual([old.id, old.version, old.state], [ID, 1, 'retired']);
            const newest = (await t.get(`/api/v1/gallery/${ID}?version=2`)).json().blueprint;
            assert.strictEqual(newest.state, 'published');
        });

        await check('the signed-in API says the same of that version: retired, never the frozen "published"', async () => {
            const ana = t.network.addUser('run-cmd-ana');
            const r = await t.get(`/api/v1/blueprints/${ID}?version=1`, { as: ana });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.deepStrictEqual([r.json().blueprint.version, r.json().blueprint.state], [1, 'retired']);
            assert.strictEqual((await t.get(`/api/v1/blueprints/${ID}?version=2`, { as: ana })).json().blueprint.state, 'published');
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
