'use strict';
/**
 * One version, start to end (plan 254): an Expert's page at ?version=N shows that published version with its own grade,
 * and Try it, Install and Remix carry N. A version published after the page was read, one that asks for more, is not
 * what the person installs or copies: they get the version whose asks they said yes to, and the newer one waits as
 * pending. A sign-in, a refusal and Back return to the version read, on openvibe.actor and openvibe.expert; a yes from a
 * form that names no version, or one that takes no new installs, agrees to nothing and shows the newest for review.
 *   node test/expert-pinned.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const { pinOf } = require('../server/http/expert-pages');

const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const ID = 'bp_stream_producer';
const WIDER = 'hands:ov:media.clip.create';
const EXPERT = { host: 'openvibe.expert', 'x-forwarded-host': 'openvibe.expert' };
const nextOf = (r) => decodeURIComponent((/[?&]next=([^&]*)/.exec(r.headers.get('location') || '') || [])[1] || '');
const hrefs = (text) => [...text.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

(async () => {
    await check('a version is a whole number from 1; anything else means the latest', async () => {
        assert.deepStrictEqual(['1', '12', 3].map(pinOf), [1, 12, 3]);
        assert.deepStrictEqual(['0', '-1', '1.5', 'x', '', null, undefined, '1234567'].map(pinOf), [null, null, null, null, null, null, null, null]);
    });

    const t = await boot({ env: { EXPERT_OAUTH_CLIENT_SECRET: 'expert-secret' } });
    const s = t.ctx.s;
    try {
        // Version 1 is checked (4 of 5); version 2 then asks for one thing more: it makes clips of the stream.
        const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
        assert.strictEqual(v1.version, 1);
        await s.db.query(`INSERT INTO expert_checks (blueprint_id, version, example, ask, good, answer, score, level, model, cost_usd)
            VALUES ($1, 1, 0, 'ask', 'good', 'A run of show.', 4, 'Good', 'test', 0)`, [ID]);
        // Two people before version 2: dee installs version 1; cy opens its install screen and says yes only after.
        const dee = t.network.addUser('pinned-dee');
        const cy = t.network.addUser('pinned-cy');
        const deeYes = await t.get(`/experts/${ID}/install`, { as: dee, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'dee', agreed: 'all' } });
        assert.strictEqual(deeYes.status, 303, deeYes.text.slice(0, 300));
        const cyScreen = await t.get(`/experts/${ID}/install`, { as: cy });
        assert.ok(cyScreen.text.includes('name="version" value="1"'), 'the screen names the version it shows');
        const next = { ...v1, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } };
        await blueprints.saveDraft(s, 'service:actor', ID, next);
        const pub = await blueprints.publish(s, 'service:actor', ID);
        assert.strictEqual(pub.doc.version, 2);
        const pendingOf = async (u) => {
            const row = await s.db.one('SELECT version, pending, agreed FROM agent_installs WHERE owner = $1', [`user:${u.subject}`]);
            const agreed = typeof row.agreed === 'string' ? JSON.parse(row.agreed) : row.agreed;
            return [Number(row.version), row.pending == null ? null : Number(row.pending), agreed.includes(WIDER)];
        };

        await check('published after the install: version 1 stays, version 2 pending, its new ask not taken', async () => {
            assert.deepStrictEqual(await pendingOf(dee), [1, 2, false]);
        });

        await check('published between the screen and the yes: version 1 is installed and version 2 waits as pending', async () => {
            const yes = await t.get(`/experts/${ID}/install`, { as: cy, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'cy', agreed: 'all' } });
            assert.strictEqual(yes.status, 303, yes.text.slice(0, 400));
            assert.deepStrictEqual(await pendingOf(cy), [1, 2, false], 'the same as when it was published after');
            const agent = /\/me\/agents\/(agt_[A-Za-z0-9]+)/.exec(yes.headers.get('location'))[1];
            const wire = blueprints.installWire(await blueprints.installOf(s, `user:${cy.subject}`, agent));
            assert.deepStrictEqual([wire.blueprint, wire.pending], [`${ID}@1`, `${ID}@2`], 'the install says so');
        });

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
            assert.deepStrictEqual(await pendingOf(ada), [1, 2, false], 'installed after version 2: it is pending');
        });

        await check('the install screen of version 1 says version 2 is newer, and Back is version 1\'s page', async () => {
            const screen = await t.get(`/experts/${ID}/install?version=1`, { as: ada });
            assert.match(screen.text, /Version 2 is newer\. This installs version 1 and only what it may do below; version 2 waits on your agent as an update until you say yes to it\./);
            assert.ok(hrefs(screen.text).includes(`/experts/${ID}?version=1`), 'Back (and the crumb) to the version read');
            assert.ok(!hrefs(screen.text).includes(`/experts/${ID}`), 'never to the newest');
            const newest = await t.get(`/experts/${ID}/install?version=2`, { as: ada });
            assert.ok(!newest.text.includes('is newer'));
        });

        await check('a refusal keeps the version: the screen again with version 1, its Back to version 1', async () => {
            const no = await t.get(`/experts/${ID}/install`, { as: ada, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'ada' } });
            assert.strictEqual(no.status, 422);
            assert.ok(no.text.includes('Say yes to what it may do first.') && no.text.includes('name="version" value="1"'));
            assert.ok(!no.text.includes('Makes clips of your stream'));
            assert.ok(hrefs(no.text).includes(`/experts/${ID}?version=1`));
        });

        await check('signing in returns to the version read: Try it, Install and Remix', async () => {
            const tryIt = await t.get(`/experts/${ID}/try`, { method: 'POST', headers: SAME, form: { starter: '0', version: '1' } });
            assert.deepStrictEqual([tryIt.status, nextOf(tryIt)], [303, `/experts/${ID}?version=1`]);
            const install = await t.get(`/experts/${ID}/install`, { method: 'POST', headers: SAME, form: { version: '1', agreed: 'all' } });
            assert.deepStrictEqual([install.status, nextOf(install)], [303, `/experts/${ID}/install?version=1`]);
            const remix = await t.get(`/experts/${ID}/remix`, { method: 'POST', headers: SAME, form: { version: '1' } });
            assert.deepStrictEqual([remix.status, nextOf(remix)], [303, `/experts/${ID}?version=1`]);
            const screen = await t.get(`/experts/${ID}/install?version=1`);
            assert.deepStrictEqual([screen.status, nextOf(screen)], [303, `/experts/${ID}/install?version=1`]);
            const plain = await t.get(`/experts/${ID}/try`, { method: 'POST', headers: SAME, form: { starter: '0' } });
            assert.strictEqual(nextOf(plain), `/experts/${ID}`, 'no version named, none added');
        });

        await check('on openvibe.expert: the version 1 page, its sign-in and Back stay on version 1', async () => {
            const pageV1 = await t.get(`/${ID}?version=1`, { headers: EXPERT });
            assert.strictEqual(pageV1.status, 200, pageV1.text.slice(0, 200));
            assert.match(pageV1.text, /version 1 · MIT/);
            assert.ok(hrefs(pageV1.text).includes(`/experts/${ID}/install?version=1`));
            const tryIt = await t.get(`/experts/${ID}/try`, { method: 'POST', headers: { ...SAME, ...EXPERT }, form: { starter: '0', version: '1' } });
            assert.strictEqual(nextOf(tryIt), `/experts/${ID}?version=1`);
            const back = await t.get(nextOf(tryIt), { headers: EXPERT });
            assert.deepStrictEqual([back.status, back.headers.get('location')], [301, `/${ID}?version=1`], 'after sign-in, the short address of version 1');
            const screen = await t.get(`/${ID}/install?version=1`, { as: ada, headers: EXPERT });
            assert.strictEqual(screen.status, 200, screen.text.slice(0, 200));
            assert.ok(hrefs(screen.text).includes(`/${ID}?version=1`), 'Back at openvibe.expert\'s own address of version 1');
        });

        await check('a yes from a screen that named no version installs nothing: the newest is shown for review', async () => {
            const ed = t.network.addUser('pinned-ed');
            const r = await t.get(`/experts/${ID}/install`, { as: ed, method: 'POST', headers: SAME, form: { input_channel: 'ed', agreed: 'all' } });
            assert.strictEqual(r.status, 409, r.text.slice(0, 300));
            assert.ok(r.text.includes('Read what it may do, then say yes.'));
            assert.ok(r.text.includes('name="version" value="2"') && r.text.includes('Makes clips of your stream'), 'the newest, with what it adds');
            assert.ok(r.text.includes('value="ed"'), 'what they typed is kept');
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM agent_installs WHERE owner = $1', [`user:${ed.subject}`])), 0);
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

        // Version 1 stops taking new tries and installs: a screen still open on it is stale.
        await s.db.query("UPDATE agent_blueprint_versions SET state = 'retired' WHERE blueprint_id = $1 AND version = 1", [ID]);
        const fi = t.network.addUser('pinned-fi');
        await check('a try refused on version 1 offers Install and Back for version 1', async () => {
            const r = await t.get(`/experts/${ID}/try`, { as: fi, method: 'POST', headers: SAME, form: { starter: '0', version: '1' } });
            assert.strictEqual(r.status, 409, r.text.slice(0, 300));
            assert.ok(r.text.includes('That version takes no new tries.'));
            assert.ok(hrefs(r.text).includes(`/experts/${ID}/install?version=1`) && hrefs(r.text).includes(`/experts/${ID}?version=1`));
        });

        await check('a yes on a version that takes no new installs installs nothing: the newest is shown for review', async () => {
            const r = await t.get(`/experts/${ID}/install`, { as: fi, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'fi', agreed: 'all' } });
            assert.strictEqual(r.status, 409, r.text.slice(0, 300));
            assert.ok(r.text.includes('Version 1 takes no new installs. This is version 2: read what it may do, then say yes.'));
            assert.ok(r.text.includes('name="version" value="2"') && r.text.includes('Makes clips of your stream'));
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM agent_installs WHERE owner = $1', [`user:${fi.subject}`])), 0);
            const again = await t.get(`/experts/${ID}/install`, { as: fi, method: 'POST', headers: SAME, form: { version: '2', input_channel: 'fi', agreed: 'all' } });
            assert.strictEqual(again.status, 303, 'a yes to what the newest asks installs it');
            assert.deepStrictEqual(await pendingOf(fi), [2, null, true]);
        });

        await check('a remix refused on a version keeps it: Back is that version\'s page', async () => {
            const v2 = (await blueprints.get(s, 'service:actor', ID, { version: 2 })).doc;
            const closed = { ...v2 };
            delete closed.licence;
            await blueprints.saveDraft(s, 'service:actor', ID, closed);
            assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 3);
            const r = await t.get(`/experts/${ID}/remix`, { as: fi, method: 'POST', headers: SAME, form: { version: '3' } });
            assert.strictEqual(r.status, 403, r.text.slice(0, 300));
            assert.ok(hrefs(r.text).includes(`/experts/${ID}?version=3`));
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
