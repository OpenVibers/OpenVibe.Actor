'use strict';
/**
 * The agent sheet's Memory and Access (plan 57): the sheet lists each step the person said the agent may always take,
 * and the token API lets the person rewrite or forget one of the agent's notes and take back one of those steps.
 * Another person, another agent's note or rule, and a rule already taken back are all a 404.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const personal = require('../server/agents/personal');
const allows = require('../server/agents/allows');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };
const data = (name) => ({ name, instructions: `Help with ${name}.`, mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 2, schedule: 'off', status: 'active' });

(async () => {
    const t = await boot();
    try {
        const alice = t.network.addUser('sheet-alice');
        const bob = t.network.addUser('sheet-bob');
        const owner = `user:${alice.subject}`;
        const call = (method, path, json, as = alice) => t.get(path, { as, method, json, headers: SAME });
        const made = await call('POST', '/api/v1/me/agents', data('Blog'));
        assert.strictEqual(made.status, 201, made.text);
        const id = made.json().id;
        const other = (await call('POST', '/api/v1/me/agents', data('Mail'))).json().id;
        const sheet = async () => {
            const r = await t.get(`/api/v1/me/agents/${id}?view=sheet`, { as: alice });
            assert.strictEqual(r.status, 200, r.text);
            return r.json();
        };

        await check('the sheet lists what the agent may always do, in plain words, and still matches actor.agent-sheet@1', async () => {
            const rule = (await allows.grant(t.ctx.s, owner, id, 'publish', 'openvibe.blog')).row;
            await allows.grant(t.ctx.s, owner, other, 'post', 'openvibe.social');
            const b = await sheet();
            assert.deepStrictEqual(contracts.validate('actor.agent-sheet@1', b).errors, []);
            assert.deepStrictEqual(b.agent.access.map((a) => [a.id, a.kind, a.what]), [[rule.id, 'publish', 'publishing for others to see · openvibe.blog']]);
            assert.ok(b.agent.access[0].since);
        });

        await check('a note is rewritten and forgotten from the sheet; another agent\'s note and another person are a 404', async () => {
            const note = (await personal.addMemory(t.ctx.s, owner, id, 'Posts go out on Fridays.')).row;
            const elsewhere = (await personal.addMemory(t.ctx.s, owner, other, 'Mail is short.')).row;
            const edited = await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, { text: 'Posts go out on Mondays.' });
            assert.strictEqual(edited.status, 200, edited.text);
            assert.strictEqual(edited.json().text, 'Posts go out on Mondays.');
            assert.deepStrictEqual((await sheet()).memory.map((m) => m.text), ['Posts go out on Mondays.']);
            assert.strictEqual((await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, {})).status, 422);
            assert.strictEqual((await call('PATCH', `/api/v1/me/agents/${id}/memory/${elsewhere.id}`, { text: 'Changed.' })).status, 404);
            assert.strictEqual((await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, { text: 'Changed.' }, bob)).status, 404);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/memory/${note.id}`, undefined, bob)).status, 404);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/memory/${elsewhere.id}`)).status, 404);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/memory/${note.id}`)).status, 204);
            assert.deepStrictEqual((await sheet()).memory, []);
            assert.ok(await t.ctx.s.db.maybe('SELECT id FROM actor_agent_memory WHERE id = $1', [elsewhere.id]), 'the other agent keeps its note');
        });

        await check('a step is taken back once, only by its owner and only through its own agent', async () => {
            const rule = (await sheet()).agent.access[0];
            const otherRule = (await allows.list(t.ctx.s, owner, other))[0];
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/access/${rule.id}`, undefined, bob)).status, 404);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/access/${otherRule.id}`)).status, 404);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/access/${rule.id}`)).status, 204);
            assert.deepStrictEqual((await sheet()).agent.access, []);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/access/${rule.id}`)).status, 404);
            assert.strictEqual((await allows.list(t.ctx.s, owner, other)).length, 1, 'the other agent keeps its permission');
        });
    } finally { await t.close(); }
    done();
})();
