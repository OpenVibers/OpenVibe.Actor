'use strict';
/**
 * A routine's run ends once (plan item 253). The end of a trigger's run moves its card: the answer goes into the
 * thread, a goal counts the run and its money. The task's end can reach the trigger more than once: the run's own
 * end and a stop that land together, or a late "running" after the end. Each must count, and post, one time. On
 * native PostgreSQL (npm run test:pg) the pool runs these calls side by side, so a read-then-write would count twice.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');

const SAME = { 'sec-fetch-site': 'same-origin' };

/** OpenVibe.Watch as Actor reaches it: just enough to make and run a goal. */
async function watchStub() {
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = text; }
        const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
        if (req.method === 'POST' && req.url === '/api/v1/watches') return send(201, { watch: { id: ids.newId('watch'), status: body.status || 'active', name: body.name, labels: body.labels || {}, source: body.source } });
        if (req.method === 'POST' && /^\/api\/v1\/watches\/wch_[^/]+\/schedule$/.test(req.url)) return send(200, { id: req.url.split('/')[4], schedule: body, next_due_at: '2026-11-10T08:00:00.000Z' });
        if (req.method === 'POST' && /^\/api\/v1\/watches\/wch_[^/]+\/(pause|resume)$/.test(req.url)) return send(200, { id: req.url.split('/')[4], status: req.url.endsWith('/resume') ? 'active' : 'paused' });
        if (req.method === 'PATCH' && /^\/api\/v1\/watches\/wch_[^/]+$/.test(req.url)) return send(200, { watch: { id: req.url.split('/')[4], status: 'active', ...body } });
        if (req.method === 'GET' && /^\/api\/v1\/watches\/wch_[^/]+$/.test(req.url)) return send(200, { watch: { id: req.url.split('/')[4], status: 'active' } });
        if (req.method === 'DELETE' && /^\/api\/v1\/watches\/wch_[^/]+$/.test(req.url)) return send(200, { id: req.url.split('/')[4], deleted: true });
        return send(404, { code: 'watch.not_found' });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

(async () => {
    const watch = await watchStub();
    // A run that waits inside the loop until the test lets it answer, so the test can end it from outside first.
    let gate = null;
    const loop = {
        close: async () => {},
        run: async () => {
            if (gate) { const g = gate; gate = null; g.entered(); await g.open; }
            return { text: 'Still €134.\n\nVERDICT: no — €134', sources: [], evidence: [], model: 'fake' };
        },
    };
    const t = await boot({ env: { ACTOR_WATCH_URL: watch.url }, loop });
    try {
        const ada = t.network.addUser('ada');
        const owner = `user:${ada.subject}`;
        const s = t.ctx.s;
        const vibe = await contacts.ensureVibe(s, t.config, owner);
        const as = (method, p, o = {}) => t.get(p, { as: ada, method, headers: SAME, ...o });
        const json = (method, p, body) => as(method, p, { json: body });
        const getTask = (id) => require('../server/tasks/store').getTask(s, id);
        const postsOf = async (turnId) => (await s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [turnId]))
            .map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body))
            .filter((e) => e.step === 'trigger-run');
        const counters = async (id) => {
            const r = await s.db.one('SELECT runs_used, spent_usd, failures FROM actor_triggers WHERE id = $1', [id]);
            return { runs: Number(r.runs_used), spent: Number(r.spent_usd), failures: Number(r.failures) };
        };
        const turn = async () => {
            const made = await json('POST', '/api/v1/tasks', { task: 'keep checking the price of the Framework 13 until it drops under €120' });
            const id = (made.json().task && made.json().task.id) || made.json().id;
            await t.waitFor(id);
            return id;
        };
        const goal = async (turnId) => {
            const made = await json('POST', '/api/v1/triggers', {
                agent_id: vibe.id, task: 'check the price of the Framework 13', kind: 'goal', cron: '*/30 * * * *', timezone: 'Europe/Berlin',
                goal: { text: 'the price drops under €120', done_test: 'the price is under €120', runs_max: 12 }, turn_task_id: turnId,
            });
            assert.strictEqual(made.status, 201, made.text);
            return made.json().trigger.id;
        };
        /** Start a run and hold it inside the loop; answers its task id and the hand that lets it finish. */
        const heldRun = async (triggerId) => {
            let entered; let finish;
            const inLoop = new Promise((r) => { entered = r; });
            gate = { entered, open: new Promise((r) => { finish = r; }) };
            const res = await as('POST', `/api/v1/triggers/${triggerId}/run`);
            assert.strictEqual(res.status, 201, res.text);
            await inLoop;
            return { id: res.json().task.id, finish };
        };

        await check('two ends of one run that land together count it once and post it once', async () => {
            const turnId = await turn();
            const triggerId = await goal(turnId);
            const run = await heldRun(triggerId);
            const row = await getTask(run.id);
            const result = { answer: 'Still €134.\n\nVERDICT: no — €134', sources: [] };
            // The run's own end and a stop, at the same moment, as the pool hands them two connections.
            await Promise.all([
                t.ctx.triggers.taskState({ ...row, state: 'succeeded', result, cost_usd: 0.01 }),
                t.ctx.triggers.taskState({ ...row, state: 'cancelled', cost_usd: 0.01 }),
                t.ctx.triggers.taskState({ ...row, state: 'succeeded', result, cost_usd: 0.01 }),
            ]);
            run.finish();
            await t.waitFor(run.id);
            const c = await counters(triggerId);
            assert.strictEqual(c.runs, 1, `one run is one run (counted ${c.runs})`);
            assert.ok(Math.abs(c.spent - 0.01) < 1e-9, `its money once (${c.spent})`);
            assert.strictEqual((await postsOf(turnId)).length, 1, 'one post in the thread');
        });

        await check('a late "running" after the end does not open the run again', async () => {
            const turnId = await turn();
            const triggerId = await goal(turnId);
            const run = await heldRun(triggerId);
            run.finish();
            const ended = await t.waitFor(run.id);
            assert.strictEqual(ended.state, 'succeeded');
            const before = await counters(triggerId);
            assert.strictEqual(before.runs, 1);
            await t.ctx.triggers.taskState({ ...ended, state: 'running' });
            await t.ctx.triggers.taskState(ended);
            const runRow = await s.db.one('SELECT state FROM actor_trigger_runs WHERE task_id = $1', [run.id]);
            assert.strictEqual(runRow.state, 'ok', 'the run still reads as ended');
            assert.deepStrictEqual(await counters(triggerId), before, 'nothing counted again');
            assert.strictEqual((await postsOf(turnId)).length, 1, 'nothing posted again');
        });
    } finally {
        await t.close();
        await watch.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
