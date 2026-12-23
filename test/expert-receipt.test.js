'use strict';
/**
 * An installed Expert's receipt (plan 158): the install screen's yes names the version it installs; the agent's page
 * then says which Expert and version it runs and each thing the person said yes to, read from the install record. A
 * newer version that asks for more waits, said so, and nothing of it is applied; an Expert its author stopped sharing
 * is no longer a link; a failed read says so instead of looking like an agent that never came from an Expert.
 *   node test/expert-receipt.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const contacts = require('../server/agents/contacts');

const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const ID = 'bp_stream_producer';
const panelOf = (text) => (/<section class="pa-panel" id="expert"[\s\S]*?<\/section>/.exec(text) || [''])[0];

(async () => {
    const t = await boot();
    const s = t.ctx.s;
    try {
        const ada = t.network.addUser('receipt-ada');
        let agentId;

        await check('the install screen\'s yes says which version it installs and that it does only what is listed', async () => {
            const r = await t.get(`/experts/${ID}/install`, { as: ada });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.ok(r.text.includes('Install version 1 and let it do only what is listed above'), 'the yes names the version and the scope');
        });

        await check('after the install: a notice, and the Trust tab says where it came from and what was agreed', async () => {
            const yes = await t.get(`/experts/${ID}/install`, { as: ada, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'ada', agreed: 'all' } });
            assert.strictEqual(yes.status, 303, yes.text.slice(0, 300));
            const at = yes.headers.get('location');
            agentId = /\/me\/agents\/(agt_[A-Za-z0-9]+)/.exec(at)[1];
            const landed = await t.get(at, { as: ada });
            assert.strictEqual(landed.status, 200, landed.text.slice(0, 300));
            assert.match(landed.text, /class="notice ok" role="status">Installed Stream producer, version 1\. It may do only what you said yes to/);
            const p = panelOf((await t.get(`/me/agents/${agentId}?tab=trust`, { as: ada })).text);
            assert.ok(p, 'the receipt is on the agent\'s page');
            assert.ok(p.includes(`Installed from <a href="/experts/${ID}?version=1">Stream producer</a>, version 1,`), p.slice(0, 400));
            assert.ok(p.includes('Posts in your chat (asks you first each time)'), 'each yes in the install screen\'s words');
            assert.ok(p.includes('asks you before spending money, using a password or key'), 'the floor still asks');
            assert.ok(!p.includes('is newer'), 'nothing waits yet');
            const plain = await t.get(`/me/agents/${agentId}`, { as: ada });
            assert.ok(!plain.text.includes('class="notice ok" role="status">Installed'), 'the notice is only for the landing');
        });

        await check('an agent not made from an Expert has no receipt', async () => {
            const own = (await contacts.create(s, t.config, `user:${ada.subject}`, { name: 'Mine', level: 'ask' })).row;
            const r = await t.get(`/me/agents/${own.id}?tab=trust&installed=1`, { as: ada });
            assert.strictEqual(r.status, 200);
            assert.ok(!r.text.includes('id="expert"') && !r.text.includes('notice ok" role="status">Installed'));
        });

        await check('a newer version that asks for more waits; the agent keeps version 1 and only what was agreed', async () => {
            const before = await s.db.one('SELECT instructions, apps FROM actor_agents WHERE id = $1', [agentId]);
            const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(s, 'service:actor', ID, { ...v1, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } });
            assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);
            const p = panelOf((await t.get(`/me/agents/${agentId}?tab=trust`, { as: ada })).text);
            assert.ok(p.includes('Version 2 is newer and waits for your yes. Until then this agent keeps version 1'), p.slice(0, 600));
            assert.ok(p.includes('version 1,') && !p.includes('Makes clips of your stream'), 'the new ask is not shown as agreed');
            const after = await s.db.one('SELECT instructions, apps FROM actor_agents WHERE id = $1', [agentId]);
            assert.deepStrictEqual(after, before, 'the previous config is kept until the yes');
        });

        await check('a failed read says so, not "no Expert"', async () => {
            const real = blueprints.installOf;
            blueprints.installOf = async () => { throw new Error('db down'); };
            try {
                const r = await t.get(`/me/agents/${agentId}?tab=trust&installed=1`, { as: ada });
                assert.strictEqual(r.status, 200);
                assert.ok(panelOf(r.text).includes('could not be read just now'), 'the failure is said');
                assert.ok(!r.text.includes('notice ok" role="status">Installed'), 'no success line on a failed read');
            } finally { blueprints.installOf = real; }
        });

        await check('its author stops sharing it: the receipt stays, without a link', async () => {
            assert.strictEqual(await blueprints.remove(s, 'service:actor', ID), true);
            const p = panelOf((await t.get(`/me/agents/${agentId}?tab=trust`, { as: ada })).text);
            assert.ok(p.includes('Installed from <b>Stream producer</b>, version 1,'), p.slice(0, 400));
            assert.ok(p.includes('Its author no longer shares it.') && !p.includes(`href="/experts/${ID}`));
            assert.ok(p.includes('Posts in your chat (asks you first each time)'), 'what was agreed is still said');
        });

        await check('somebody else cannot read the receipt', async () => {
            const bo = t.network.addUser('receipt-bo');
            const r = await t.get(`/me/agents/${agentId}?tab=trust`, { as: bo });
            assert.ok(!panelOf(r.text) && !r.text.includes('Stream producer'), String(r.status));
        });
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        await t.close();
    }
    done();
})();
