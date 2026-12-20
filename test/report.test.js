'use strict';
/** The Actor session-report producer (item 30): builder shape + the Report client's token/POST contract,
 *  both against fake fetch — no network, no boot. check() throughout so failures count (done() exits 1). */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { createReportClient, buildActorReport } = require('../server/report');

(async () => {
    {
        await check('buildActorReport: a succeeded standalone task becomes one actor report', async () => {
            const row = {
                id: 'tsk_01', requester: 'user:usr_01', task: 'Summarize the inbox', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', started_at: '2026-12-20T00:00:05.000Z', finished_at: '2026-12-20T00:02:05.000Z',
                result: { answer: 'Three letters matter.', tests: { passed: 4, failed: 0 } }, model: 'muse-x',
            };
            const body = buildActorReport(row, '2026-12-20T00:03:00.000Z');
            assert.equal(body.source, 'actor');
            assert.equal(body.owner, 'usr_01', 'owner is the bare subject');
            assert.equal(body.task.ref, 'tsk_01');
            assert.equal(body.outcome, 'done');
            assert.equal(body.summary, 'Three letters matter.');
            assert.equal(body.worked_seconds, 120);
            assert.deepEqual(body.models, ['muse-x']);
            assert.equal(body.timeline[0].status, 'passed');
            assert.deepEqual(body.timeline[0].tests, { passed: 4, failed: 0 });
            assert.deepEqual(body.proof.tests, { passed: 4, failed: 0 });
        });

        await check('buildActorReport: failed and cancelled map to failed/stopped with reasons kept', async () => {
            const base = {
                id: 'tsk_02', requester: 'user:usr_02', task: 'Do a thing', created_at: '2026-12-20T00:00:00.000Z',
                started_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: null, model: null,
            };
            const failed = buildActorReport({ ...base, state: 'failed', error_detail: 'the tool timed out' }, '2026-12-20T00:02:00.000Z');
            assert.equal(failed.outcome, 'failed');
            assert.equal(failed.stopped_because, 'the tool timed out');
            assert.equal(failed.summary, 'the tool timed out');
            assert.equal(failed.timeline[0].status, 'failed');
            const stopped = buildActorReport({ ...base, state: 'cancelled' }, '2026-12-20T00:02:00.000Z');
            assert.equal(stopped.outcome, 'stopped');
            assert.equal(stopped.timeline[0].status, 'skipped');
            assert.equal(stopped.summary, 'Task finished.');
        });

        await check('client: service token is fetched once (cached) and the report POSTs Bearer to /internal/session-reports', async () => {
            const calls = [];
            const fetchImpl = async (url, init) => {
                calls.push({ url: String(url), init });
                if (String(url).endsWith('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok-1' }) };
                return { ok: true, status: 201, json: async () => ({ id: 'srp_1' }) };
            };
            const client = createReportClient({
                config: { oauth: { clientId: 'actor', clientSecret: 'sekret' }, networkInternalUrl: 'http://net.test' },
                fetchImpl, log: { warn() {} }, now: () => 1000,
            });
            // Point the report base at the fake by env-free config override below via send URL capture.
            const out = await client.send({ source: 'actor', task: { ref: 'tsk_01' } });
            assert.equal(out.id, 'srp_1');
            const post = calls.find((c) => c.url.includes('/internal/session-reports'));
            assert.ok(post, 'the report POST happened');
            assert.equal(post.init.headers.Authorization, 'Bearer tok-1');
            const form = new URLSearchParams(calls[0].init.body);
            assert.equal(form.get('audience'), 'openvibe.report');
            assert.equal(form.get('scope'), 'report.session.write');
            assert.equal(form.get('client_id'), 'actor');
            await client.send({ source: 'actor', task: { ref: 'tsk_02' } });
            assert.equal(calls.filter((c) => c.url.endsWith('/oauth/token')).length, 1, 'the token is cached within its TTL');
        });

        await check('client: a Report refusal surfaces its status and detail', async () => {
            const fetchImpl = async (url) => String(url).endsWith('/oauth/token')
                ? { ok: true, status: 200, json: async () => ({ access_token: 'tok-2' }) }
                : { ok: false, status: 403, json: async () => ({ detail: 'capability missing' }) };
            const client = createReportClient({
                config: { oauth: { clientId: 'actor', clientSecret: 'sekret' }, networkInternalUrl: 'http://net.test' },
                fetchImpl, log: { warn() {} }, now: () => 1000,
            });
            await assert.rejects(client.send({ source: 'actor' }), (err) => err.status === 403 && /capability missing/.test(err.message));
        });
    }

    await check('engine hook: an ended task sends one actor report; a failing Report never fails the task', async () => {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        const sent = [];
        let failSends = false;
        const fakeClient = {
            async send(payload) {
                sent.push(payload);
                if (failSends) throw new Error('Report is down');
                return { id: 'srp_x' };
            },
        };
        const t = await boot({ reportClient: fakeClient });
        try {
            const u = t.network.addUser('rep');
            const owner = `user:${u.subject}`;
            const insert = async (task) => {
                const id = t.ctx.s.newId('tsk');
                await store.insertTask(t.ctx.s, { id, requester: owner, task, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso() });
                return id;
            };
            const running = await insert('Still working');
            await t.ctx.engine.setState(running, 'running');
            assert.equal(sent.length, 0, 'a task that has not ended sends nothing');
            const doneId = await insert('Report me');
            await t.ctx.engine.setState(doneId, 'succeeded', { result: { answer: 'All done.' }, finished_at: t.ctx.s.iso() });
            assert.equal(sent.length, 1, 'the ended task sent exactly one report');
            assert.equal(sent[0].source, 'actor');
            assert.equal(sent[0].task.ref, doneId);
            assert.equal(sent[0].owner, u.subject);
            assert.equal(sent[0].outcome, 'done');
            failSends = true;
            const failedId = await insert('Report fails');
            await t.ctx.engine.setState(failedId, 'failed', { error_detail: 'boom', finished_at: t.ctx.s.iso() });
            const row = await store.getTask(t.ctx.s, failedId);
            assert.equal(row.state, 'failed', 'the task still ends failed when Report is down');
            assert.equal(sent.length, 2, 'the failing send was attempted and swallowed');
            assert.equal(sent[1].outcome, 'failed');
            assert.equal(sent[1].stopped_because, 'boom');
        } finally {
            await t.close();
        }
    });

    await done();
})().catch((err) => { console.error(err); process.exit(1); });
