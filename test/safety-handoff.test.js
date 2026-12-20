'use strict';
/**
 * Item 89 (Safety, consent and secrets): the cross-adapter acceptance the safety matrix (#854) does not pin —
 * the always-ask floor cannot be allowed away at any level, secret-bearing steps never reach the approvals
 * table (step payloads are redacted and the day guard's evidence is built from them), every adapter surface is
 * classified, and the sign-in handoff (hand_to_person) is lane- and computer-bound at the day guard.
 *
 *   node test/safety-handoff.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const levels = require('../server/agents/levels');
const kinds = require('../server/agents/kinds');
const allows = require('../server/agents/allows');
const actions = require('../server/agents/actions');

const SAME = { 'sec-fetch-site': 'same-origin' };
const SECRET = 'hunter2-sentinel-secret';

async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}

(async () => {
    let clock = Date.now();
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        await check('floor: every always-ask category asks at full level, even with a matching always-allow rule', async () => {
            for (const category of ['money', 'password', 'delete', 'new_recipient']) {
                const d = await levels.decide({ level: 'full', categories: [category], act: 'act',
                    allow: { rules: [{ kind: 'money', target: 'pay' }], kind: 'money', target: 'pay' } });
                assert.deepStrictEqual([d.ask, d.floor], [true, category], category);
            }
        });
        await check('floor kinds can never be always-allowed', async () => {
            assert.strictEqual(kinds.allowable('money'), false);
            assert.strictEqual(kinds.allowable('computer.input'), false);
            const bea = t.network.addUser('bea');
            const actor = (await api(bea)).json();
            const g = await allows.grant(t.ctx.s, 'user:' + bea.subject, actor.id, 'money', 'pay the bill');
            assert.ok(g.error, 'granting the money kind always-allow is refused');
        });
        await check('secret steps: payloads redact the secret and typing can never be always-allowed', async () => {
            const typed = actions.stepFor('computer_input', { machine: 'dev_1', action: 'type', text: SECRET });
            assert.strictEqual(typed.target, null, 'typing target is never always-allowable');
            assert.ok(!JSON.stringify(typed).includes(SECRET), 'typed secret stays out of the step payload');
            const fill = actions.stepFor('computer_browser', { machine: 'dev_1', action: 'fill', selector: '#password', text: SECRET });
            assert.strictEqual(fill.category, 'password', 'filling a password field is a floor step');
            assert.ok(!JSON.stringify(fill).includes(SECRET), 'filled secret stays out of the step payload');
        });
        await check('adapter surface: four adapters, hand_to_person only inside the DESK lanes', async () => {
            assert.deepStrictEqual(Object.keys(t.ctx.adapters.run).sort(), ['codes', 'open-model', 'openai-agent', 'openvibe-runtime']);
            assert.ok(t.ctx.registry.get('hand_to_person'), 'hand_to_person is in the tool registry');
            assert.ok(t.ctx.day.lanes.custom.tools.includes('hand_to_person'), 'DESK lanes carry the handoff');
            assert.ok(!t.ctx.day.lanes.brief_me.tools.includes('hand_to_person'), 'brief_me carries no handoff');
        });

        const bea = t.network.addUser('bea2');
        const owner = 'user:' + bea.subject;
        const tool = { acts: true, description: 'Hand a step to the person.' };
        const park = async () => {
            t.providers.reset();
            t.providers.state.smart = 'tool';
            t.providers.state.script = [{ content: 'Which city?', tool_calls: [{ id: 'ask_1', type: 'function', function: {
                name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city?', options: ['Paris', 'Berlin'] }) } }] }];
            const [id] = await t.ctx.day.tick();
            assert.ok(id, 'a due goal starts a run');
            await until(async () => (await t.ctx.day.asks(owner))[0]);
            return id;
        };
        await check('handoff guard: lane and selected-computer bound, approved only for the chosen machine', async () => {
            const actor = (await api(bea)).json();
            assert.equal((await api(bea, '/resume', {})).status, 200);
            const brief = (await api(bea, '/goals', { text: 'Brief me', lane: 'brief_me' })).json();
            const briefId = await park();
            const outside = await t.ctx.day.guardTool(briefId, 'hand_to_person', { machine: 'dev_1' }, tool);
            assert.ok(outside.isError && /outside this goal/.test(outside.text), 'a lane without DESK refuses the handoff');
            const briefAsk = (await t.ctx.day.asks(owner))[0];
            assert.equal((await api(bea, '/asks/' + briefAsk.id + '/answer', { text: 'Paris' })).status, 200);
            await t.waitFor(briefId, undefined, 60000);
            await api(bea, '/pause', {});
            const patchRes = await api(bea, '/goals/' + brief.id, { enabled: false }, 'PATCH');
            assert.strictEqual(patchRes.status, 200, 'disable brief goal: ' + patchRes.text);
            clock += 2 * 86400000;
            await api(bea, '/resume', {});
            await api(bea, '/goals', { text: 'Custom work', lane: 'custom' });
            const id = await park();
            const noComputer = await t.ctx.day.guardTool(id, 'hand_to_person', { machine: 'dev_1' }, tool);
            assert.ok(noComputer.isError && /No computer is selected/.test(noComputer.text), 'no selected computer refuses the handoff');
            await t.ctx.s.db.query("UPDATE actors SET computer='{\"kind\":\"openvibe\"}' WHERE id=$1", [actor.id]);
            const wrong = await t.ctx.day.guardTool(id, 'hand_to_person', { machine: 'dev_other' }, tool);
            assert.ok(wrong.isError && /OpenVibe computer/.test(wrong.text), 'another machine refuses the handoff');
            assert.deepStrictEqual(await t.ctx.day.guardTool(id, 'hand_to_person', { machine: 'run:ses_ABC' }, tool), { approved: true }, 'the selected OpenVibe computer may receive the handoff');
            // Evidence: real parked cycles — stored approval evidence must not carry the secret.
            const parkAsk = (await t.ctx.day.asks(owner))[0];
            await api(bea, '/asks/' + parkAsk.id + '/decline', {});
            await t.waitFor(id, undefined, 60000);
            const evidenceOf = async (taskId) => t.ctx.s.db.maybe('SELECT evidence,kind FROM actor_day_asks WHERE task_id=$1 AND kind=$2 ORDER BY created_at DESC LIMIT 1', [taskId, 'approve_action']);
            const drive = async (toolName, args) => {
                const reg = t.ctx.registry.get(toolName);
                let acted = 0;
                reg.available = () => true;
                reg.run = async () => { acted++; return { text: 'acted' }; };
                t.providers.reset();
                t.providers.state.smart = 'tool';
                t.providers.state.script = [{ content: 'Working.', tool_calls: [{ id: 'call_1', type: 'function', function: {
                    name: toolName, arguments: JSON.stringify(args) } }] }];
                await api(bea, '/pause', {});
                clock += 2 * 86400000;
                await api(bea, '/resume', {});
                await t.ctx.s.db.query("UPDATE actors SET computer='{\"kind\":\"openvibe\"}' WHERE id=$1", [actor.id]);
                const [runId] = await t.ctx.day.tick();
                assert.ok(runId, 'a due goal starts the evidence run');
                const ask = await until(async () => (await t.ctx.day.asks(owner)).find((q) => q.kind === 'approve_action'));
                assert.equal(acted, 0, 'nothing acted before approval');
                const again = () => {
                    t.providers.reset();
                    t.providers.state.script = [{ content: 'Working.', tool_calls: [{ id: 'call_1', type: 'function', function: {
                        name: toolName, arguments: JSON.stringify(args) } }] }, { content: 'Done.' }];
                };
                return { runId, ask, acted: () => acted, again };
            };
            const typed = await drive('computer_input', { machine: 'run:ses_ABC', action: 'type', text: SECRET });
            const typedRow = await evidenceOf(typed.runId);
            assert.ok(typedRow && !JSON.stringify(typedRow.evidence).includes(SECRET), 'approval evidence carries no typed secret');
            typed.again();
            assert.equal((await api(bea, '/asks/' + typed.ask.id + '/answer', {})).status, 200);
            await t.waitFor(typed.runId, undefined, 60000);
            assert.equal(typed.acted(), 1, 'the approved typing ran exactly once');
            const filled = await drive('computer_browser', { machine: 'run:ses_ABC', action: 'fill', selector: '#password', text: SECRET });
            const filledRow = await evidenceOf(filled.runId);
            assert.ok(filledRow && !JSON.stringify(filledRow.evidence).includes(SECRET), 'approval evidence carries no filled secret');
            filled.again();
            assert.equal((await api(bea, '/asks/' + filled.ask.id + '/answer', {})).status, 200);
            await t.waitFor(filled.runId, undefined, 60000);
            assert.equal(filled.acted(), 1, 'the approved fill ran exactly once');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
