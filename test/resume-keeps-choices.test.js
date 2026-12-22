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
 * The tools are a real registry (so the approval gate runs) over a temporary folder: `send_note` acts and asks first;
 * `read_probe` reads and hangs on its first call, which is where the process dies. The model layer is the boot's own,
 * wrapped to note which model and tier each call asked for; the call itself goes to the stand-in providers.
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

const KEY = crypto.randomBytes(32).toString('hex');
const CHOSEN = 'anthropic/claude-sonnet-5-5';
const BUDGET = 0.03;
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

/** The boot's model layer, noting each call's chosen model and tier; the call itself runs on the stand-ins. */
function notingModels(real, seen, phase) {
    const models = Object.create(real);
    models.chat = async (args = {}) => {
        const choice = real.currentChoice();
        const system = String((((args.messages || [])[0]) || {}).content || '');
        seen.push({ phase: phase.now, loop: LOOP_PROMPT.test(system), model: (choice && choice.model) || null, tier: args.tier || null, messages: args.messages || [] });
        return await real.withChoice(null, () => real.chat(args));
    };
    return models;
}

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
    const seen = [];
    const phase = { now: 'before' };
    const models = notingModels(t.ctx.models, seen, phase);
    const db = t.ctx.s.db;
    const pendingFor = (id) => db.many("SELECT * FROM actor_approvals WHERE task_id = $1 AND state = 'pending'", [id]);
    try {
        t.config.loop.selfReflections = 0;
        let id = null;
        let approvalId = null;
        let spentBefore = 0;

        await check('before the restart: the turn runs on the chosen model and way, and asks before acting', async () => {
            const first = await createApp({ config: t.config, store: t.ctx.s, registry, models, log: quiet });
            t.providers.reset();
            t.providers.state.script = [
                toolTurn('Sending the note first.', call('n1', 'send_note', { to: 'Sam', text: 'See you at six.' })),
                toolTurn('Reading the fixture while that waits.', call('p1', 'read_probe', { path: '/one.txt' })),
            ];
            const out = await createTask({
                s: t.ctx.s, config: t.config, engine: first.ctx.engine, principal: { requester: owner, project: null },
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
            const loopCalls = seen.filter((c) => c.loop);
            assert.ok(loopCalls.length >= 2, 'the loop called the model before the restart');
            for (const c of loopCalls) assert.deepStrictEqual([c.model, c.tier], [CHOSEN, 'best']);
        });

        await check('after the restart: the same model, tier and budget, and the same one approval still waiting', async () => {
            assert.ok(id, 'the first check started the task');
            phase.now = 'after';
            t.providers.state.script = [
                toolTurn('Reading the fixture again after the restart.', call('p2', 'read_probe', { path: '/one.txt' })),
                { content: 'The fixture was read. The note to Sam waits for your yes.' },
            ];
            const second = await createApp({ config: t.config, store: t.ctx.s, registry, models, log: quiet });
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
                const after = seen.filter((c) => c.phase === 'after' && c.loop);
                assert.ok(after.length >= 1, 'the resumed turn called the model');
                for (const c of after) assert.deepStrictEqual([c.model, c.tier], [CHOSEN, 'best'], 'every resumed call asks for the chosen model at the chosen tier');
                const checkpoint = await t.ctx.checkpoints.last(id);
                assert.deepStrictEqual([checkpoint.state.mode, checkpoint.state.tier], ['best', 'best']);

                // The budget, and what was spent before the restart.
                assert.strictEqual(Number(ended.budget_task), BUDGET, 'the budget is the one the person set');
                assert.ok(Number(ended.cost_usd) >= spentBefore, `the spend before the restart is kept (${ended.cost_usd} >= ${spentBefore})`);
                assert.ok(Number(ended.cost_usd) <= BUDGET, 'the resumed turn stayed inside the budget');

                // The approval it was waiting on.
                const pending = await pendingFor(id);
                assert.deepStrictEqual(pending.map((a) => a.id), [approvalId], 'the same one approval still waits; none was added');
                const all = await db.many('SELECT id FROM actor_approvals WHERE task_id = $1', [id]);
                assert.strictEqual(all.length, 1, 'the resume did not ask again');
                assert.strictEqual(runs.send_note, 0, 'the action still has not run');
                const told = after[0].messages.some((m) => m.role === 'tool' && String(m.content).includes(`/me/approvals/${approvalId}`));
                assert.ok(told, 'the resumed turn still tells the model the action waits for the person');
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
