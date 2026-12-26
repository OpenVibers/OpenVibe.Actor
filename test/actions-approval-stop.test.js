'use strict';
/**
 * A task that stopped at its approval (plan 61, one queue for work needing you): the engine ends a coding task that
 * must be approved first as 'succeeded' with result.approval and nothing run. The Action Center lists it once, as
 * that approval (waiting, approve/decline), with the step its worker stopped at and what it spent; never as done.
 * Once the approval is decided the task is an ordinary item again. Both engine paths that stop this way are run here.
 */
const assert = require('assert');
const crypto = require('crypto');
const { serviceAuth, validate } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const items = require('../server/actions/items');

(async () => {
    let asksInLoop = false;
    const tRef = {};
    const loop = {
        async run(args) {
            // The codes_task tool's own gate inside the loop: a request for the person, and nothing ran.
            if (asksInLoop) {
                const approvals = require('../server/agents/approvals');
                await approvals.request(tRef.ctx.s, { owner: args.requester, taskId: args.taskId, kind: 'codes.task', summary: 'Start a coding task on your machine', payload: { instruction: 'Write a small unittest example' } });
                return { text: 'Asked first.', evidence: [], sources: [], family: 'deepseek', brain: { steps: [{ tool: 'codes_task', ok: false }] } };
            }
            return { text: 'Codes started the requested change. [E1]', evidence: [{ id: 'E1', tool: 'codes_task', input: { instruction: 'Edit' }, text: 'Codes started the task.', sources: [], artifacts: [], refs: [] }], sources: [], family: 'deepseek', brain: { steps: [{ tool: 'codes_task', ok: true }] } };
        },
        async close() {},
    };
    const t = await boot({ loop });
    tRef.ctx = t.ctx;
    try {
        const token = (cap) => {
            const now = Math.floor(Date.now() / 1000);
            return serviceAuth.signServiceToken({ iss: t.network.url, sub: 'svc:network', actor_type: 'service', aud: ['openvibe.actor'], cap, iat: now, exp: now + 300, jti: crypto.randomUUID() }, t.network.privatePem);
        };
        const reader = token(['actor.actions.read']);
        const decider = token(['actor.approval.decide']);
        const person = t.network.addUser('queue-owner');
        const other = t.network.addUser('queue-other');
        t.providers.state.cls = 'code';
        const same = { as: person, headers: { 'sec-fetch-site': 'same-origin' } };
        const list = async (who = person) => {
            const res = await t.get(`/api/v1/actions?subject=${who.subject}`, { bearer: reader });
            assert.strictEqual(res.status, 200, res.text);
            const list = res.json().items;
            for (const it of list) assert.ok(validate('common.action-item@1', it).valid, JSON.stringify(validate('common.action-item@1', it).errors));
            return list;
        };

        let first;
        await check('a coding task stopped at its approval is listed once, waiting, with the step it stopped at', async () => {
            const r = await t.get('/api/v1/tasks', { ...same, json: { task: 'Edit the README in https://github.com/octocat/Hello-World' } });
            assert.strictEqual(r.status, 201, r.text);
            const row = await t.waitFor(r.json().id);
            assert.strictEqual(row.state, 'succeeded');
            first = { task: row.id, approval: row.result.approval.id };

            const got = await list();
            assert.ok(!got.some((i) => i.id === first.task), 'the stopped task is not a done item');
            assert.ok(!got.some((i) => i.bucket === 'done'), JSON.stringify(got.map((i) => [i.id, i.bucket])));
            const ask = got.find((i) => i.id === first.approval);
            assert.deepStrictEqual([ask.kind, ask.bucket, ask.state, ask.actions], ['approval', 'waiting', 'pending', ['approve', 'decline', 'open']]);
            assert.match(ask.step, /^Stopped at: Start a coding task on your machine in .+\. Nothing has run yet\.$/);
            assert.strictEqual(ask.href, `https://openvibe.actor/me/approvals/${first.approval}`);
            assert.strictEqual(got.filter((i) => i.bucket === 'waiting').length, 1, 'one decision counts once');
        });

        await check('the loop\'s own codes_task ask stops the same way', async () => {
            asksInLoop = true;
            const r = await t.get('/api/v1/tasks', { ...same, json: { task: 'Write a small unittest example', agent: 'codes', level: 'full' } });
            assert.strictEqual(r.status, 201, r.text);
            const row = await t.waitFor(r.json().id);
            asksInLoop = false;
            assert.strictEqual(row.state, 'succeeded', `${row.error_code}: ${row.error_detail}`);
            const got = await list();
            assert.ok(!got.some((i) => i.id === row.id));
            const ask = got.find((i) => i.id === row.result.approval.id);
            assert.deepStrictEqual([ask.bucket, ask.state], ['waiting', 'pending']);
            assert.match(ask.step, /^Stopped at: Start a coding task on your machine\. Nothing has run yet\.$/);
            // Declined: nothing will run, so the task is an item of its own again, and the approval leaves the queue.
            const res = await t.get(`/api/v1/approvals/${row.result.approval.id}/decide`, { method: 'POST', bearer: decider, json: { decision: 'decline' }, headers: { 'X-OV-Subject': person.subject } });
            assert.strictEqual(res.status, 200, res.text);
            const after = await list();
            assert.ok(!after.some((i) => i.id === row.result.approval.id));
            assert.strictEqual(after.find((i) => i.id === row.id).state, 'succeeded');
        });

        await check('approving it runs the work as a new task; the old one is no longer held', async () => {
            const res = await t.get(`/api/v1/approvals/${first.approval}/decide`, { method: 'POST', bearer: decider, json: { decision: 'approve' }, headers: { 'X-OV-Subject': person.subject } });
            assert.strictEqual(res.status, 200, res.text);
            // The same yes again (a retry after a lost reply) answers the state it is in, and lists nothing twice.
            const again = await t.get(`/api/v1/approvals/${first.approval}/decide`, { method: 'POST', bearer: decider, json: { decision: 'approve' }, headers: { 'X-OV-Subject': person.subject } });
            assert.strictEqual(again.status, 200, again.text);
            const got = await list();
            assert.ok(!got.some((i) => i.id === first.approval && i.bucket === 'waiting'));
            assert.strictEqual(got.filter((i) => i.id === first.task).length, 1);
            assert.strictEqual(got.filter((i) => i.bucket === 'waiting').length, 0);
        });

        await check('an approval that expired while it waited lets its task go back to its own item', async () => {
            const r = await t.get('/api/v1/tasks', { ...same, json: { task: 'Edit the docs in https://github.com/octocat/Hello-World' } });
            assert.strictEqual(r.status, 201, r.text);
            const row = await t.waitFor(r.json().id);
            const held = await list();
            assert.ok(!held.some((i) => i.id === row.id) && held.some((i) => i.id === row.result.approval.id));
            // Its clock ran out: approvals.list marks it expired on the next read, so nothing waits on the person.
            await t.ctx.s.db.query('UPDATE actor_approvals SET expires_at = $2 WHERE id = $1', [row.result.approval.id, new Date(Date.now() - 1000).toISOString()]);
            const after = await list();
            assert.ok(!after.some((i) => i.id === row.result.approval.id));
            assert.strictEqual(after.find((i) => i.id === row.id).state, 'succeeded');
        });

        await check('only a real stop counts: an answer naming an approval, a failure, or another task\'s approval is not held', async () => {
            const row = { id: 'tsk_x', state: 'succeeded', result: { answer: 'see', approval: { id: 'apr_1' }, checked: { by: 'none' } } };
            assert.strictEqual(items.stoppedAtApproval(row), 'apr_1');
            assert.strictEqual(items.stoppedAtApproval({ ...row, result: JSON.stringify(row.result) }), 'apr_1');
            assert.strictEqual(items.stoppedAtApproval({ ...row, result: { ...row.result, checked: { by: 'openai' } } }), null, 'a checked answer was delivered');
            assert.strictEqual(items.stoppedAtApproval({ ...row, state: 'failed' }), null);
            assert.strictEqual(items.stoppedAtApproval({ ...row, result: { answer: 'x' } }), null);
            assert.strictEqual(items.stoppedAtApproval({ ...row, result: null }), null);
            // Another person's queue never takes this person's stopped task or approval.
            const theirs = await list(other);
            assert.ok(!theirs.some((i) => i.id === first.task || i.id === first.approval));
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
