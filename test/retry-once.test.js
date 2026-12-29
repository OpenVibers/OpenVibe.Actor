'use strict';
/**
 * Trying a task again starts it once (plan 127): POST /api/v1/tasks/:id/retry marks the new task with `retry:<id>`, so
 * a second press, or the same Retry Network sends again after a timeout, answers the first new task (200) and starts and
 * charges nothing more. The owner and Network acting for the owner both get that first task; the new task can itself be
 * tried again; another person still gets 404; a service that may not read the first new task hears it was tried again.
 * The twin paths make the same decision: the Dock's list (GET /api/v1/actions) offers no Retry on a task already tried
 * again, and the conversation's Try again and the task page's Try again in Best mode use the same key, so pressing either
 * twice starts one task, and a press after the Dock's Retry opens the task that one started.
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
        const reader = token('svc:network', ['actor.actions.read']);
        // The hidden fields of a page's Try again form, as the browser sends them.
        const formOf = (page, re) => {
            const m = re.exec(page);
            assert.ok(m, 'the page has its Try again form');
            const fields = {};
            for (const x of m[1].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) fields[x[1]] = x[2].replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
            return fields;
        };
        const CHAT_FORM = /<form method="post" action="\/chat" class="ct-retry[^"]*">(.*?)<\/form>/s;
        const TASK_FORM = /<form method="post" action="\/tasks" class="inline">(.*?)<\/form>/s;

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

        await check('the Dock offers no Retry on a task already tried again, and still offers it on the new task once that stops', async () => {
            const gus = t.network.addUser('once-gus');
            const id = await failedTask(gus);
            const item = async (taskId) => {
                const res = await t.get(`/api/v1/actions?subject=${gus.subject}`, { bearer: reader });
                assert.strictEqual(res.status, 200, res.text);
                return res.json().items.find((i) => i.id === taskId);
            };
            assert.deepStrictEqual((await item(id)).actions, ['open', 'retry'], 'before');
            const first = await retryAs(network, gus, id);
            assert.strictEqual(first.status, 201, first.text);
            const runId = first.json().run.id;
            await t.waitFor(runId);
            const was = await item(id);
            assert.deepStrictEqual(was.actions, ['open'], 'a Retry here would only answer the task it started');
            assert.strictEqual(was.run_error.action, 'open');
            await db.query('UPDATE tasks SET state = \'failed\', error_code = \'actor.agents.exhausted\', error_detail = \'No agent finished this task.\' WHERE id = $1', [runId]);
            assert.deepStrictEqual((await item(runId)).actions, ['open', 'retry'], 'the new task keeps its own Retry');
        });

        await check('the conversation\'s Try again pressed twice starts one task, and after the Dock\'s Retry it opens that task', async () => {
            const hal = t.network.addUser('once-hal');
            const id = await failedTask(hal);
            const form = formOf((await t.get(`/chat/${id}`, { as: hal })).text, CHAT_FORM);
            const before = await count(hal);
            const both = await Promise.all([t.get('/chat', { as: hal, form, headers: SAME }), t.get('/chat', { as: hal, form, headers: SAME })]);
            assert.deepStrictEqual(both.map((r) => r.status), [303, 303], both.map((r) => r.text).join(' | '));
            assert.strictEqual(both[0].headers.get('location'), both[1].headers.get('location'), 'both open the same task');
            assert.strictEqual(await count(hal), before + 1, 'one task was started');
            const newId = /\/chat\/(tsk_[0-9A-Z]{26})/.exec(both[0].headers.get('location'))[1];
            await t.waitFor(newId);

            const other = await failedTask(hal);
            const viaDock = await retryAs(network, hal, other);
            assert.strictEqual(viaDock.status, 201, viaDock.text);
            const later = formOf((await t.get(`/chat/${other}`, { as: hal })).text, CHAT_FORM);
            const press = await t.get('/chat', { as: hal, form: later, headers: SAME });
            assert.strictEqual(press.status, 303, press.text);
            assert.strictEqual(press.headers.get('location'), `/chat/${viaDock.json().run.id}#t-${viaDock.json().run.id}`, 'the task the Dock started');
            assert.strictEqual(await count(hal), before + 3, 'the second original and its one new task');
            await t.waitFor(viaDock.json().run.id);
        });

        await check('the task page\'s Try again in Best mode pressed twice starts one task', async () => {
            const ida = t.network.addUser('once-ida');
            const id = await failedTask(ida);
            const form = formOf((await t.get(`/tasks/${id}?view=details`, { as: ida })).text, TASK_FORM);
            const before = await count(ida);
            const first = await t.get('/tasks', { as: ida, form, headers: SAME });
            const second = await t.get('/tasks', { as: ida, form, headers: SAME });
            assert.deepStrictEqual([first.status, second.status], [303, 303], second.text);
            assert.strictEqual(second.headers.get('location'), first.headers.get('location'), 'the same task');
            assert.strictEqual(await count(ida), before + 1, 'one task was started');
            const viaApi = await retry(ida, id);
            assert.deepStrictEqual([viaApi.status, `/chat/${viaApi.json().run.id}`], [200, first.headers.get('location')], 'the route answers it too');
            await t.waitFor(viaApi.json().run.id);
        });

        await check('words that are not the stopped task\'s own start a task as any other message does', async () => {
            const jo = t.network.addUser('once-jo');
            const id = await failedTask(jo);
            const before = await count(jo);
            const res = await t.get('/chat', { as: jo, form: { task: 'Something else entirely', mode: 'balanced', again: id }, headers: SAME });
            assert.strictEqual(res.status, 303, res.text);
            const made = /\/chat\/(tsk_[0-9A-Z]{26})/.exec(res.headers.get('location'))[1];
            assert.strictEqual((await db.maybe('SELECT idem_key FROM tasks WHERE id = $1', [made])).idem_key, null, 'not marked as the retry');
            assert.strictEqual(await count(jo), before + 1);
            await t.waitFor(made);
            const viaDock = await retryAs(network, jo, id);
            assert.strictEqual(viaDock.status, 201, 'the stopped task can still be tried again');
            await t.waitFor(viaDock.json().run.id);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
