'use strict';
/**
 * Trying a task again starts it once (plan 127): POST /api/v1/tasks/:id/retry marks the new task with `retry:<id>`, so
 * a second press, or the same Retry Network sends again after a timeout, answers the first new task (200) and starts and
 * charges nothing more. The owner and Network acting for the owner both get that first task; the new task can itself be
 * tried again; another person still gets 404; a service that may not read the first new task hears it was tried again.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids, serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    try {
        const db = t.ctx.s.db;
        const token = (sub, cap) => {
            const now = Math.floor(Date.now() / 1000);
            return serviceAuth.signServiceToken({ iss: t.network.url, sub, actor_type: 'service', aud: ['openvibe.actor'], cap, iat: now, exp: now + 300, jti: crypto.randomUUID() }, t.network.privatePem);
        };
        const network = token('svc:network', ['actor.task.create']);
        const watch = token('svc:watch', ['actor.task.create']);

        async function failedTask(person, { via = null } = {}) {
            const id = ids.newId('task');
            await db.query(`INSERT INTO tasks (id, requester, via, task, mode, budget_task, budget_day, state, error_code, error_detail, created_at, finished_at)
                VALUES ($1, $2, $3, 'What is two plus two?', 'cheapest', 0.001, 1, 'failed', 'actor.agents.exhausted', 'No agent finished this task.', $4, $4)`,
            [id, `user:${person.subject}`, via, new Date().toISOString()]);
            return id;
        }
        const count = async (person) => Number((await db.maybe('SELECT count(*) AS n FROM tasks WHERE requester = $1', [`user:${person.subject}`])).n);
        const retry = (person, id, json = {}) => t.get(`/api/v1/tasks/${id}/retry`, { as: person, json, headers: SAME });
        const retryAs = (bearer, person, id) => t.get(`/api/v1/tasks/${id}/retry`, { bearer, method: 'POST', json: {}, headers: { 'X-OV-Subject': person.subject } });

        await check('the owner presses Retry twice: one new task, and the second press answers it', async () => {
            const ann = t.network.addUser('once-ann');
            const id = await failedTask(ann);
            const before = await count(ann);
            const first = await retry(ann, id);
            assert.strictEqual(first.status, 201, first.text);
            const runId = first.json().run.id;
            const second = await retry(ann, id, { mode: 'best' });
            assert.strictEqual(second.status, 200, second.text);
            assert.strictEqual(second.json().run.id, runId, 'the same new task');
            assert.strictEqual(second.headers.get('location'), `/api/v1/tasks/${runId}`);
            assert.strictEqual(await count(ann), before + 1, 'one task was started');
            await t.waitFor(runId);
        });

        await check('Network repeats the owner\'s Retry after a timeout: it gets the same task, and so does the owner after Network', async () => {
            const ben = t.network.addUser('once-ben');
            const id = await failedTask(ben);
            const before = await count(ben);
            const first = await retry(ben, id);
            assert.strictEqual(first.status, 201, first.text);
            const again = await retryAs(network, ben, id);
            assert.deepStrictEqual([again.status, again.json().run.id], [200, first.json().run.id], again.text);
            await t.waitFor(first.json().run.id);

            const other = await failedTask(ben);
            const viaNetwork = await retryAs(network, ben, other);
            assert.strictEqual(viaNetwork.status, 201, viaNetwork.text);
            const repeat = await retryAs(network, ben, other);
            assert.deepStrictEqual([repeat.status, repeat.json().run.id], [200, viaNetwork.json().run.id], 'Network\'s own repeat');
            const byOwner = await retry(ben, other);
            assert.deepStrictEqual([byOwner.status, byOwner.json().run.id], [200, viaNetwork.json().run.id], 'the owner sees the task Network started');
            assert.strictEqual(await count(ben), before + 3, 'the second original and one new task for each');
            await t.waitFor(viaNetwork.json().run.id);
        });

        await check('two presses at the same moment start one task', async () => {
            const cy = t.network.addUser('once-cy');
            const id = await failedTask(cy);
            const before = await count(cy);
            const both = await Promise.all([retry(cy, id), retry(cy, id)]);
            assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 201], both.map((r) => r.text).join(' | '));
            assert.strictEqual(both[0].json().run.id, both[1].json().run.id);
            assert.strictEqual(await count(cy), before + 1);
            await t.waitFor(both[0].json().run.id);
        });

        await check('the new task, once it stops, can be tried again itself', async () => {
            const dee = t.network.addUser('once-dee');
            const id = await failedTask(dee);
            const first = await retry(dee, id);
            assert.strictEqual(first.status, 201, first.text);
            const runId = first.json().run.id;
            await t.waitFor(runId);
            await db.query('UPDATE tasks SET state = \'failed\', error_code = \'actor.agents.exhausted\', error_detail = \'No agent finished this task.\' WHERE id = $1', [runId]);
            const next = await retry(dee, runId);
            assert.strictEqual(next.status, 201, next.text);
            assert.notStrictEqual(next.json().run.id, runId);
            await t.waitFor(next.json().run.id);
        });

        await check('another person still gets 404, and a service that may not read the first new task is told it was tried again', async () => {
            const eve = t.network.addUser('once-eve');
            const fay = t.network.addUser('once-fay');
            const id = await failedTask(eve, { via: 'service:watch' });
            assert.strictEqual((await retry(fay, id)).status, 404, 'another person');
            assert.strictEqual((await retryAs(network, fay, id)).status, 404, 'Network acting for another person');
            const viaNetwork = await retryAs(network, eve, id);
            assert.strictEqual(viaNetwork.status, 201, viaNetwork.text);
            const before = await count(eve);
            const byWatch = await retryAs(watch, eve, id);
            assert.deepStrictEqual([byWatch.status, byWatch.json().code], [409, 'actor.task.retried'], byWatch.text);
            assert.ok(!byWatch.text.includes(viaNetwork.json().run.id), 'without the task it cannot read');
            assert.strictEqual(await count(eve), before, 'nothing more started');
            await t.waitFor(viaNetwork.json().run.id);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
