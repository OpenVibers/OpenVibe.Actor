'use strict';
/**
 * Plan card 17, AW-05: a yes to a coding task in the conversation (POST /api/v1/runs/:id/approvals/:approval) links the
 * task it started, in its answer and on the approval step a reopened menu or openvibe.chat reads again, so both follow
 * that same task. One yes is one task: the same answer again (a lost reply, a second tab) or two at once never start a
 * second one. A hand-off Actor did not see end is not done; a hidden task is not linked; a row from before says Approved.
 *   node test/approval-started-link.test.js
 */
const assert = require('assert');
const approvals = require('../server/agents/approvals');
const { boot, check, done } = require('./helpers/boot');

const PROJECT = 'prj_01M7A6T4Y2ZNWTMM8VR6HW5T17';

async function askingTurn(t, user, id) {
    const at = new Date().toISOString();
    await t.ctx.s.db.exec('INSERT INTO tasks SELECT * FROM jsonb_populate_record(NULL::tasks, $1::jsonb)', [JSON.stringify({
        id, requester: `user:${user.subject}`, project_id: PROJECT, task: 'Code something on my machine', mode: 'balanced', state: 'succeeded',
        budget_task: 0.05, budget_day: 0.5, last_seq: 1, webhooks: [], level: 'ask', created_at: at, finished_at: at,
        result: { answer: 'Your agent wants to start a coding task on your machine.', agent: 'openvibe-runtime', class: 'code' },
    })]);
    await t.ctx.s.db.exec('INSERT INTO task_events (task_id, seq, body) VALUES ($1, 1, $2::jsonb)', [id, JSON.stringify({ kind: 'state', state: 'running', seq: 1, task_id: id, at })]);
}
const ask = (t, user, taskId, work) => approvals.request(t.ctx.s, { owner: `user:${user.subject}`, taskId, kind: 'codes.task', summary: 'Start a coding task on your machine', payload: { task: work } });
const answer = (t, user, runId, aprId, a) => t.get(`/api/v1/runs/${runId}/approvals/${aprId}`, { bearer: t.network.userToken(user), method: 'POST', json: { answer: a } });
const card = async (t, user, runId, aprId) => (await t.get(`/api/v1/runs/${runId}/steps?conversation=1`, { as: user })).json().steps.find((x) => x.kind === 'approval' && x.result.approval === aprId);
const codingTasks = async (t, user, work) => (await t.ctx.s.db.many("SELECT id FROM tasks WHERE requester = $1 AND agent = 'codes' AND task = $2", [`user:${user.subject}`, work])).map((r) => r.id);

(async () => {
    const t = await boot();
    try {
        const ada = t.network.addUser('ada-started');
        const root = 'tsk_01M7P78K4FGZ6J3PNXDMT9N9JB';
        await askingTurn(t, ada, root);

        await check('the yes links the task it started, and a reopen reads the same link on the step', async () => {
            const apr = await ask(t, ada, root, 'Write wordstats.py');
            const yes = await answer(t, ada, root, apr.id, 'approve');
            assert.strictEqual(yes.status, 200, yes.text);
            const started = yes.json().started;
            assert.match(started.id, /^tsk_/);
            assert.strictEqual(started.run, root, 'a turn of this conversation');
            assert.strictEqual(started.url, `https://openvibe.actor/chat/${started.id}`);
            assert.ok(['planning', 'running', 'done', 'failed'].includes(started.status), started.status);
            await t.waitFor(started.id);
            const step = await card(t, ada, root, apr.id);
            assert.deepStrictEqual({ ...step.result.started, status: undefined }, { ...started, status: undefined }, JSON.stringify(step.result));
            assert.match(step.result.answer_label, /^Approved · the coding task (is done|did not finish)$/, step.result.answer_label);
        });

        await check('the same yes again answers the same task; a different answer is still a conflict', async () => {
            const apr = await ask(t, ada, root, 'Add a README');
            const first = (await answer(t, ada, root, apr.id, 'approve')).json();
            const again = await answer(t, ada, root, apr.id, 'approve');
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().repeat, true);
            assert.strictEqual(again.json().started.id, first.started.id);
            assert.deepStrictEqual(await codingTasks(t, ada, 'Add a README'), [first.started.id], 'no second task');
            assert.strictEqual((await answer(t, ada, root, apr.id, 'decline')).status, 409);
            assert.strictEqual((await answer(t, ada, root, apr.id, 'approve_always')).status, 409, 'once is not always');
            await t.waitFor(first.started.id);
        });

        await check('two yeses at once (the conversation and the approvals page) start one task, and both follow it', async () => {
            const apr = await ask(t, ada, root, 'Run the tests');
            const owner = `user:${ada.subject}`;
            const both = await Promise.all([
                approvals.decide(t.ctx, owner, apr.id, 'approve', { parentId: root }),
                approvals.decide(t.ctx, owner, apr.id, 'approve'),
            ]);
            const ids = await codingTasks(t, ada, 'Run the tests');
            assert.strictEqual(ids.length, 1, `one task, not ${ids.length}`);
            assert.deepStrictEqual(both.map((o) => o.task && o.task.id), [ids[0], ids[0]], JSON.stringify(both.map((o) => o.error)));
            const again = await answer(t, ada, root, apr.id, 'approve');
            assert.deepStrictEqual([again.status, again.json().started.id], [200, ids[0]]);
            await t.waitFor(ids[0]);
        });

        await check('a no that lands while the yes is making the task wins: nothing starts and the step says Declined', async () => {
            const owner = `user:${ada.subject}`;
            // The no lands at the one moment between the yes reading the request as pending and the task's transaction.
            const atTx = (fn) => {
                const tx = t.ctx.s.tx;
                let once = true;
                t.ctx.s.tx = async (body) => { if (once) { once = false; await fn(); } return tx(body); };
                return () => { t.ctx.s.tx = tx; };
            };
            const apr = await ask(t, ada, root, 'Delete the old branch');
            let no = null;
            let restore = atTx(async () => { no = await approvals.decide(t.ctx, owner, apr.id, 'decline'); });
            const yes = await answer(t, ada, root, apr.id, 'approve').finally(restore);
            assert.strictEqual(no.row.state, 'declined', JSON.stringify(no));
            assert.strictEqual(yes.status, 409, yes.text);
            assert.strictEqual((await t.ctx.s.db.one('SELECT state FROM actor_approvals WHERE id = $1', [apr.id])).state, 'declined');
            assert.deepStrictEqual(await codingTasks(t, ada, 'Delete the old branch'), [], 'no coding task after a no');
            const step = await card(t, ada, root, apr.id);
            assert.deepStrictEqual([step.result.answer_label, step.result.started], ['Declined', undefined]);
            // The Action Center's idempotent decide answers the request as it stands, a no, and starts nothing either.
            const other = await ask(t, ada, root, 'Drop the table');
            restore = atTx(async () => { await approvals.decide(t.ctx, owner, other.id, 'decline'); });
            const quiet = await approvals.decide(t.ctx, owner, other.id, 'approve', { idempotent: true }).finally(restore);
            assert.deepStrictEqual([quiet.row && quiet.row.state, quiet.task], ['declined', undefined], JSON.stringify(quiet));
            assert.deepStrictEqual(await codingTasks(t, ada, 'Drop the table'), []);
        });

        await check('a request still pending but already linked to another task (main #934\'s early link) starts nothing', async () => {
            // Main's hand-off notes link the task before the yes is written; a request left that way (its yes stopped at
            // the always-allow grant) is answered another way: a later yes never starts a second task for it.
            const owner = `user:${ada.subject}`;
            const apr = await ask(t, ada, root, 'Rename the module');
            const earlier = (await approvals.decide(t.ctx, owner, (await ask(t, ada, root, 'Earlier work')).id, 'approve')).task.id;
            await t.ctx.s.db.query('UPDATE actor_approvals SET result_task_id = $2 WHERE id = $1', [apr.id, earlier]);
            const yes = await approvals.decide(t.ctx, owner, apr.id, 'approve');
            assert.deepStrictEqual([yes.status, yes.task], [409, undefined], JSON.stringify(yes));
            assert.deepStrictEqual(await codingTasks(t, ada, 'Rename the module'), [], 'no second task');
            const row = await t.ctx.s.db.one('SELECT state, result_task_id FROM actor_approvals WHERE id = $1', [apr.id]);
            assert.deepStrictEqual([row.state, row.result_task_id], ['pending', earlier], 'the link it had stays');
            await t.waitFor(earlier);
        });

        await check('a yes given on the approvals page: the step follows that task as its own conversation', async () => {
            const apr = await ask(t, ada, root, 'Fix the build');
            const out = await approvals.decide(t.ctx, `user:${ada.subject}`, apr.id, 'approve');
            assert.ok(out.task, out.error);
            await t.waitFor(out.task.id);
            const step = await card(t, ada, root, apr.id);
            assert.deepStrictEqual([step.result.started.id, step.result.started.run], [out.task.id, out.task.id]);
        });

        await check('a hand-off Actor did not see end is not done; a hidden one is gone, not linked', async () => {
            const apr = await ask(t, ada, root, 'Port it to Rust');
            const id = (await answer(t, ada, root, apr.id, 'approve')).json().started.id;
            await t.waitFor(id);
            await t.ctx.s.db.query("UPDATE tasks SET state = 'succeeded', result = $2::jsonb WHERE id = $1", [id, JSON.stringify({ answer: 'Your machine is still on it.', unfinished: true, handoff: { to: 'codes', state: 'running', task_id: null, url: 'https://openvibe.codes/tasks/x' } })]);
            let step = await card(t, ada, root, apr.id);
            assert.strictEqual(step.result.started.status, 'not_finished');
            assert.strictEqual(step.result.answer_label, 'Approved · the coding task is not finished on your machine');
            // main's #885: a Stop is said only when OpenVibe.Codes confirmed it. A task stopped while its Codes task is not
            // known to have ended keeps an open link, so the step says not finished, never stopped.
            const link = { to: 'codes', task_id: null, url: 'https://openvibe.codes/tasks/x', stop: true };
            await t.ctx.s.db.query("UPDATE tasks SET state = 'cancelled', result = $2::jsonb WHERE id = $1", [id, JSON.stringify({ handoff: { ...link, state: 'running' } })]);
            step = await card(t, ada, root, apr.id);
            assert.deepStrictEqual([step.result.started.status, step.result.answer_label], ['not_finished', 'Approved · the coding task is not finished on your machine']);
            await t.ctx.s.db.query("UPDATE tasks SET state = 'cancelled', result = $2::jsonb WHERE id = $1", [id, JSON.stringify({ handoff: { ...link, state: 'cancelled' } })]);
            step = await card(t, ada, root, apr.id);
            assert.deepStrictEqual([step.result.started.status, step.result.answer_label], ['stopped', 'Approved · the coding task was stopped'], 'a stop Codes confirmed');
            await t.ctx.s.db.query('UPDATE tasks SET hidden_at = $2 WHERE id = $1', [id, new Date().toISOString()]);
            step = await card(t, ada, root, apr.id);
            assert.deepStrictEqual(step.result.started, { id, status: 'gone' });
            const again = (await answer(t, ada, root, apr.id, 'approve')).json();
            assert.deepStrictEqual(again.started, { id, status: 'gone' }, 'the repeat never links it either');
        });

        await check('an approval from before the link, or one declined, says how it was answered and links nothing', async () => {
            const old = await ask(t, ada, root, 'Old work');
            await t.ctx.s.db.query("UPDATE actor_approvals SET state = 'approved', decided_at = $2, decision_scope = 'once' WHERE id = $1", [old.id, new Date().toISOString()]);
            let step = await card(t, ada, root, old.id);
            assert.deepStrictEqual([step.result.answer_label, step.result.started], ['Approved', undefined]);
            const no = await ask(t, ada, root, 'Not this');
            assert.strictEqual((await answer(t, ada, root, no.id, 'decline')).status, 200);
            const twice = await answer(t, ada, root, no.id, 'decline');
            assert.deepStrictEqual([twice.status, twice.json().approval.state, twice.json().started], [200, 'declined', undefined]);
            step = await card(t, ada, root, no.id);
            assert.deepStrictEqual([step.result.answer_label, step.result.started], ['Declined', undefined]);
            assert.deepStrictEqual(await codingTasks(t, ada, 'Not this'), []);
        });
    } finally { await t.close(); }
    done();
})();
