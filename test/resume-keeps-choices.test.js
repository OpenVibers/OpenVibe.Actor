'use strict';
/**
 * A worker restart in the middle of a turn (plan 59: one agent runtime; "failure test across worker restart"). The
 * person chose a model, a way of running (mode best) and a budget, and the turn already asked them to approve an
 * action. The process dies inside a later tool call; a new process resumes the task from its checkpoint. The resumed
 * turn must:
 *   - ask for the same model on every call, at the same tier, as before the restart;
 *   - keep the task's budget and what it had already spent (never reset to zero);
 *   - keep the one approval it was waiting on: still pending, not asked again, the action not run, and the model
 *     still told that the action waits for the person.
 *
 * After the restart the model tries the same note again: the person still has one card for it, the original one.
 *
 * The tools are a real registry (so the approval gate runs) over a temporary folder: `send_note` acts and asks first;
 * `read_probe` reads and hangs on its first call, which is where the process dies. The model layer is Actor's own, with
 * OpenVibe.AI's router on as in production: every call leaves the process as a run of ai.complete naming the model,
 * which a stand-in OpenVibe.AI notes, prices at PRICE and answers through the stand-in providers. So the test sees the
 * model each call really asked for, and what each call cost against the task's budget.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { createApp } = require('../server/app');
const { createTask } = require('../server/tasks/create');
const { createRegistry } = require('../server/runtime/tools');
const { createModels, AI_PROVIDER } = require('../server/runtime/models');
const { RATES } = require('../server/agents/catalog');

const KEY = crypto.randomBytes(32).toString('hex');
const CHOSEN = 'anthropic/claude-sonnet-5-5';
const BUDGET = 0.03;
// What the stand-in OpenVibe.AI charges for each call: small enough that the turn fits in the budget, large enough
// that a lost or a doubled charge shows.
const PRICE = 0.0007;
const AI_URL = 'https://ai.test';
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const LOOP_PROMPT = /You are OpenVibe Actor's agent/;

function toolRegistry() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-resume-'));
    fs.writeFileSync(path.join(dir, 'send_note.js'), `module.exports = {
        name: 'send_note', description: 'Send a short note to one of the person\\'s contacts.',
        input: { type: 'object', properties: { to: { type: 'string' }, text: { type: 'string' } }, required: ['to', 'text'] },
        scope: 'person', acts: true,
        step: (input) => ({ kind: 'actor.action', summary: 'Send a note to ' + String(input.to || ''), payload: input, target: 'send_note' }),
        async run() { globalThis.__resumeRuns.send_note += 1; return { text: 'sent' }; },
    };`);
    fs.writeFileSync(path.join(dir, 'read_probe.js'), `module.exports = {
        name: 'read_probe', description: 'Read a fixture without changing anything.',
        input: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        scope: 'public',
        async run() {
            globalThis.__resumeRuns.read_probe += 1;
            if (globalThis.__resumeRuns.read_probe === 1) return new Promise(() => {});
            return { text: 'the fixture was read' };
        },
    };`);
    return createRegistry({ dir, strict: true, log: quiet });
}

/**
 * Actor's model layer with the router on, over a stand-in OpenVibe.AI. Each run of ai.complete is noted (the model it
 * names, the person it is for, its messages), priced at PRICE and answered by the stand-in providers' chat endpoint.
 * The layer is wrapped only to note the tier and the choice each call was made under; nothing is changed on the way.
 */
function routerModels(config, standIn, seen, phase) {
    const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) return reply(200, { access_token: 'tok_router', token_type: 'Bearer', expires_in: 300, scope: 'ai.run.create' });
        if (!u.startsWith(`${AI_URL}/`)) return globalThis.fetch(url, opts);
        if (!u.includes('/api/v1/runs')) return reply(404, {});
        const body = JSON.parse(String(opts.body || '{}'));
        const input = body.input || {};
        const system = String((((input.messages || [])[0]) || {}).content || '');
        const answer = await (await globalThis.fetch(`${standIn}/openai/chat/completions`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'stand-in', messages: input.messages, tools: input.tools, response_format: input.response_format, max_tokens: input.max_tokens }),
        })).json();
        seen.ai.push({ phase: phase.now, loop: LOOP_PROMPT.test(system), model: input.model || null, subject: (body.on_behalf_of && body.on_behalf_of.id) || null, messages: input.messages || [], cost: PRICE });
        return reply(201, { run: { id: `run_${seen.ai.length}`, status: 'succeeded', output: { choices: answer.choices, model: input.model }, usage: { tokens_in: 1000, tokens_out: 100, cost_usd: PRICE }, provenance: { model: input.model } } });
    };
    const real = createModels({ config, rates: RATES, fetchImpl, log: quiet });
    const models = Object.create(real);
    // A capped run sends a call only on a stated price (Actor #859), and no card here prices OpenVibe.AI's router. This
    // stand-in OpenVibe.AI states its one price, PRICE, for the router route, both to the loop's pricing of the next
    // call and to the admission models.chat asks right before it sends; every other route is priced as before.
    const stated = (route) => (route && route.provider === AI_PROVIDER && route.available !== false && route.estimate == null
        ? { ...route, estimate: PRICE, free: false } : route);
    models.estimateCall = async (args) => stated(await real.estimateCall(args));
    models.withAdmission = (admit, fn) => real.withAdmission(typeof admit === 'function' ? (route) => admit(stated(route)) : admit, fn);
    models.chat = async (args = {}) => {
        const choice = real.currentChoice();
        const system = String((((args.messages || [])[0]) || {}).content || '');
        seen.calls.push({ phase: phase.now, loop: LOOP_PROMPT.test(system), chosen: (choice && choice.model) || null, tier: args.tier || null });
        return await real.chat(args);
    };
    return models;
}

const sum = (list) => list.reduce((n, c) => n + c.cost, 0);
const near = (a, b) => Math.abs(a - b) < 1e-9;

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolTurn = (text, c) => ({ content: text, tool_calls: [c] });

async function waitFor(fn, ms = 15_000) {
    const until = Date.now() + ms;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > until) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 25));
    }
}

async function stopProcess(built) {
    try { await built.ctx.engine.stop(); } catch { /* stopped */ }
    try { await built.ctx.webhooks.stop(); } catch { /* stopped */ }
    try { built.ctx.keys.client.stop(); } catch { /* stopped */ }
    try { if (built.ctx.vibeDelivery) built.ctx.vibeDelivery.stop(); } catch { /* stopped */ }
}

(async () => {
    globalThis.__resumeRuns = { send_note: 0, read_probe: 0 };
    const runs = globalThis.__resumeRuns;
    const registry = toolRegistry();
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY }, registry });
    const person = t.network.addUser('resume-choices');
    const owner = `user:${person.subject}`;
    const seen = { calls: [], ai: [] };
    const phase = { now: 'before' };
    // Production's shape: the model layer is OpenVibe.AI's router (runs API), and the engine reads the same config.
    const config = { ...t.config, ai: { ...t.config.ai, router: true, exchangeRouter: false, url: AI_URL } };
    const models = routerModels(config, t.providers.url, seen, phase);
    const db = t.ctx.s.db;
    const pendingFor = (id) => db.many("SELECT * FROM actor_approvals WHERE task_id = $1 AND state = 'pending'", [id]);
    try {
        t.config.loop.selfReflections = 0;
        let id = null;
        let approvalId = null;
        let spentBefore = 0;

        await check('before the restart: the turn runs on the chosen model and way, and asks before acting', async () => {
            const first = await createApp({ config, store: t.ctx.s, registry, models, log: quiet });
            t.providers.reset();
            t.providers.state.script = [
                toolTurn('Sending the note first.', call('n1', 'send_note', { to: 'Sam', text: 'See you at six.' })),
                toolTurn('Reading the fixture while that waits.', call('p1', 'read_probe', { path: '/one.txt' })),
            ];
            const out = await createTask({
                s: t.ctx.s, config, engine: first.ctx.engine, principal: { requester: owner, project: null },
                body: { task: 'Tell Sam I will see him at six, then read the fixture.', mode: 'best', model: CHOSEN, budget: { per_task_usd: BUDGET } },
            });
            assert.ok(!out.code, `${out.code}: ${out.detail}`);
            id = out.task.id;
            // The process dies inside the read, after the approval went out and a checkpoint holds it.
            await waitFor(async () => {
                const cp = await t.ctx.checkpoints.last(id);
                return cp && runs.read_probe >= 1 ? cp : null;
            });
            const pending = await pendingFor(id);
            assert.strictEqual(pending.length, 1, 'the action asked the person once');
            approvalId = pending[0].id;
            assert.strictEqual(pending[0].kind, 'actor.action');
            assert.strictEqual(runs.send_note, 0, 'the action did not run without a yes');
            await first.ctx.engine.stop();
            await stopProcess(first);
            const row = await store.getTask(t.ctx.s, id);
            assert.strictEqual(row.state, 'running', 'a stopped process leaves the task open for its resume');
            spentBefore = Number(row.cost_usd) || 0;
            assert.ok(spentBefore > 0, 'the turn had spent something before the restart');
            assert.ok(near(spentBefore, sum(seen.ai)), `the task counted every call OpenVibe.AI charged (${spentBefore} = ${sum(seen.ai)})`);
            const loopCalls = seen.calls.filter((c) => c.loop);
            assert.ok(loopCalls.length >= 2, 'the loop called the model before the restart');
            for (const c of loopCalls) assert.deepStrictEqual([c.chosen, c.tier], [CHOSEN, 'best']);
            const sent = seen.ai.filter((c) => c.loop);
            assert.strictEqual(sent.length, loopCalls.length, 'every loop call reached OpenVibe.AI');
            for (const c of sent) assert.deepStrictEqual([c.model, c.subject], [CHOSEN, person.subject], 'each call names the chosen model, for the person');
        });

        await check('after the restart: the same model, tier and budget, and the same one approval still waiting', async () => {
            assert.ok(id, 'the first check started the task');
            phase.now = 'after';
            // The model reads the fixture again, then tries the very same note once more (the loop allows a second
            // identical call, and the stalled-step rule only holds a tool back for one turn).
            t.providers.state.script = [
                toolTurn('Reading the fixture again after the restart.', call('p2', 'read_probe', { path: '/one.txt' })),
                toolTurn('Sending the note to Sam.', call('n2', 'send_note', { to: 'Sam', text: 'See you at six.' })),
                { content: 'The fixture was read. The note to Sam waits for your yes.' },
            ];
            const second = await createApp({ config, store: t.ctx.s, registry, models, log: quiet });
            try {
                const bootOut = await second.ctx.engine.resumeInterrupted();
                assert.deepStrictEqual(bootOut.resumed, [id]);
                const ended = await waitFor(async () => {
                    const r = await store.getTask(t.ctx.s, id);
                    return ['succeeded', 'failed', 'cancelled', 'needs_you'].includes(r.state) ? r : null;
                });
                assert.strictEqual(ended.state, 'succeeded', ended.error_detail || '');

                // The chosen model and way of running.
                assert.strictEqual(ended.model, CHOSEN, 'the task still names the chosen model');
                assert.strictEqual(ended.mode, 'best', 'the task still runs the way it was asked to');
                const afterCalls = seen.calls.filter((c) => c.phase === 'after' && c.loop);
                assert.ok(afterCalls.length >= 3, 'the resumed turn called the model for each step');
                for (const c of afterCalls) assert.deepStrictEqual([c.chosen, c.tier], [CHOSEN, 'best'], 'every resumed call is made under the chosen model at the chosen tier');
                const after = seen.ai.filter((c) => c.phase === 'after' && c.loop);
                assert.strictEqual(after.length, afterCalls.length, 'every resumed loop call reached OpenVibe.AI');
                for (const c of seen.ai.filter((x) => x.phase === 'after')) {
                    assert.deepStrictEqual([c.model, c.subject], [CHOSEN, person.subject], 'every resumed call that left the process names the chosen model, for the person');
                }
                const checkpoint = await t.ctx.checkpoints.last(id);
                assert.deepStrictEqual([checkpoint.state.mode, checkpoint.state.tier], ['best', 'best']);

                // The budget, and what was spent before the restart.
                assert.strictEqual(Number(ended.budget_task), BUDGET, 'the budget is the one the person set');
                const charged = sum(seen.ai.filter((c) => c.phase === 'after'));
                assert.ok(charged >= after.length * PRICE && charged > 0, 'the resumed calls were charged');
                assert.ok(near(Number(ended.cost_usd), spentBefore + charged), `the spend is what was spent before plus what the resumed calls cost (${ended.cost_usd} = ${spentBefore} + ${charged})`);
                assert.ok(charged <= BUDGET - spentBefore + 1e-9, `the resumed calls stayed inside what the budget had left (${charged} <= ${BUDGET} - ${spentBefore})`);

                // The approval it was waiting on.
                const pending = await pendingFor(id);
                assert.deepStrictEqual(pending.map((a) => a.id), [approvalId], 'the same one approval still waits; none was added');
                const all = await db.many('SELECT id FROM actor_approvals WHERE task_id = $1', [id]);
                assert.strictEqual(all.length, 1, 'the resume did not ask again, not even for the retried note');
                assert.strictEqual(runs.send_note, 0, 'the action still has not run');
                const told = after[0].messages.some((m) => m.role === 'tool' && String(m.content).includes(`/me/approvals/${approvalId}`));
                assert.ok(told, 'the resumed turn still tells the model the action waits for the person');
                // The note tried again after the restart is answered with the card that already waits.
                const retried = after[after.length - 1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'n2');
                assert.ok(retried, 'the retried note has its tool result');
                assert.ok(String(retried.content).includes(`/me/approvals/${approvalId}`), `the retry names the original approval (${String(retried.content).slice(0, 200)})`);
                const page = await t.get('/me/approvals', { as: person });
                assert.strictEqual(page.status, 200);
                assert.ok(page.text.includes(approvalId), 'the person still sees the approval');
            } finally { await stopProcess(second); }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
