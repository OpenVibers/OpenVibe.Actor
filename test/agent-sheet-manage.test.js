'use strict';
/**
 * The agent sheet's Memory and Access (plan 57): the sheet lists each step the person said the agent may always take,
 * as display metadata only (never the exact target a rule matches on), and the token API lets the person rewrite or
 * forget one of the agent's notes (the released memory routes, with their stable error codes) and take back one of
 * those steps. Another person, another agent's note or rule, and a rule already taken back are all a 404.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const personal = require('../server/agents/personal');
const allows = require('../server/agents/allows');
const kinds = require('../server/agents/kinds');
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

        await check('the sheet lists what the agent may always do as display metadata only, and still matches actor.agent-sheet@1', async () => {
            const target = 'git status on dev_private-box-7f3a';
            const rule = (await allows.grant(t.ctx.s, owner, id, 'computer.run', target)).row;
            await allows.grant(t.ctx.s, owner, other, 'post', 'openvibe.social');
            const b = await sheet();
            assert.deepStrictEqual(contracts.validate('actor.agent-sheet@1', b).errors, []);
            assert.deepStrictEqual(b.agent.access.map((a) => Object.keys(a).sort()), [['id', 'since', 'what']]);
            assert.deepStrictEqual(b.agent.access.map((a) => [a.id, a.what]), [[rule.id, kinds.label('computer.run')]]);
            assert.ok(b.agent.access[0].since);
            assert.ok(!JSON.stringify(b).includes('dev_private-box'), 'the exact target a rule matches on never leaves Actor');
            assert.ok(!JSON.stringify(b).includes('openvibe.social'), 'another agent\'s rule is not on this sheet');
        });

        await check('a note is rewritten and forgotten through the released routes, with their stable codes; another agent\'s note and another person are a 404', async () => {
            const note = (await personal.addMemory(t.ctx.s, owner, id, 'Posts go out on Fridays.')).row;
            const elsewhere = (await personal.addMemory(t.ctx.s, owner, other, 'Mail is short.')).row;
            const edited = await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, { text: 'Posts go out on Mondays.' });
            assert.strictEqual(edited.status, 200, edited.text);
            assert.strictEqual(edited.json().text, 'Posts go out on Mondays.');
            assert.deepStrictEqual((await sheet()).memory.map((m) => m.text), ['Posts go out on Mondays.']);
            // Released behaviour: a PATCH without text keeps the note as it is; empty words are refused as actor.agent.invalid.
            const same = await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, {});
            assert.strictEqual(same.status, 200, same.text);
            assert.strictEqual(same.json().text, 'Posts go out on Mondays.');
            const empty = await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, { text: '' });
            assert.deepStrictEqual([empty.status, empty.json().code], [422, 'actor.agent.invalid'], empty.text);
            const missing = [
                await call('PATCH', `/api/v1/me/agents/${id}/memory/${elsewhere.id}`, { text: 'Changed.' }),
                await call('PATCH', `/api/v1/me/agents/${id}/memory/${note.id}`, { text: 'Changed.' }, bob),
                await call('PATCH', `/api/v1/me/agents/${id}/memory/not-a-note`, { text: 'Changed.' }),
                await call('DELETE', `/api/v1/me/agents/${id}/memory/${note.id}`, undefined, bob),
                await call('DELETE', `/api/v1/me/agents/${id}/memory/${elsewhere.id}`),
            ];
            assert.deepStrictEqual(missing.map((r) => [r.status, r.json().code]), missing.map(() => [404, 'actor.agent.not_found']));
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/memory/${note.id}`)).status, 204);
            assert.deepStrictEqual((await sheet()).memory, []);
            const again = await call('DELETE', `/api/v1/me/agents/${id}/memory/${note.id}`);
            assert.deepStrictEqual([again.status, again.json().code], [404, 'actor.agent.not_found']);
            assert.ok(await t.ctx.s.db.maybe('SELECT id FROM actor_agent_memory WHERE id = $1', [elsewhere.id]), 'the other agent keeps its note');
        });

        await check('a step is taken back once, only by its owner and only through its own agent', async () => {
            const rule = (await sheet()).agent.access[0];
            const otherRule = (await allows.list(t.ctx.s, owner, other))[0];
            // The revoke is one UPDATE scoped to the person and this agent: naming this agent never revokes another's rule.
            assert.strictEqual(await allows.revoke(t.ctx.s, owner, otherRule.id, { agentId: id }), null);
            assert.strictEqual((await allows.list(t.ctx.s, owner, other)).length, 1);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/access/${rule.id}`, undefined, bob)).status, 404);
            assert.strictEqual((await call('DELETE', `/api/v1/me/agents/${id}/access/${otherRule.id}`)).status, 404);
            // Two racing revokes of the same rule: exactly one is confirmed, the other is the 404 of a rule no longer in force.
            const raced = await Promise.all([1, 2].map(() => call('DELETE', `/api/v1/me/agents/${id}/access/${rule.id}`)));
            assert.deepStrictEqual(raced.map((r) => r.status).sort(), [204, 404]);
            assert.deepStrictEqual((await sheet()).agent.access, []);
            const again = await call('DELETE', `/api/v1/me/agents/${id}/access/${rule.id}`);
            assert.deepStrictEqual([again.status, again.json().code], [404, 'actor.access.not_found']);
            assert.strictEqual((await allows.list(t.ctx.s, owner, other)).length, 1, 'the other agent keeps its permission');
        });
    } finally { await t.close(); }
    done();
})();
