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
            assert.deepEqual(body.models, [{ id: 'muse-x' }], 'the row model is Report\'s {id} shape');
            assert.equal('visibility' in body, false, 'an unset visibility is omitted, never sent as private');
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

        await check('buildActorReport: a Private task or a non-user requester produces NO report (privacy gate)', async () => {
            const base = {
                id: 'tsk_priv', requester: 'user:usr_01', task: 'Secret errand', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: { answer: 'done quietly' },
            };
            assert.equal(buildActorReport({ ...base, mode: 'private' }, 't'), null, 'mode private sends nothing');
            assert.equal(buildActorReport({ ...base, visibility: 'private' }, 't'), null, 'visibility private sends nothing');
            assert.equal(buildActorReport({ ...base, requester: 'agent:main' }, 't'), null, 'an agent requester has no owner to report to');
            assert.equal(buildActorReport({ ...base, requester: 'app:connector' }, 't'), null, 'an app requester sends nothing');
            assert.equal(buildActorReport({ ...base, requester: 'svc:system' }, 't'), null, 'a service requester sends nothing');
            assert.equal(buildActorReport({ ...base, state: 'running' }, 't'), null, 'an unfinished task sends nothing');
            const everyone = buildActorReport({ ...base, visibility: 'everyone' }, 't');
            assert.equal(everyone.visibility, 'public', 'an explicit everyone is public');
            const link = buildActorReport({ ...base, visibility: 'link' }, 't');
            assert.equal(link.visibility, 'unlisted', 'an explicit link is unlisted');
        });

        await check('buildActorReport: the stored string cost and the receipt cost/model both reach Report', async () => {
            const base = {
                id: 'tsk_cost', requester: 'user:usr_01', task: 'Costed work', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: { answer: 'ok' },
            };
            const stored = buildActorReport({ ...base, cost_usd: '$0.025' }, 't');
            assert.equal(stored.cost_usd, 0.025, 'the stored "$0.025" string parses (it used to send null)');
            const receipt = buildActorReport({
                ...base,
                receipt: { cost: { usd: 0.05, tokens: 1200, seconds: 3.5 }, model: { id: 'muse-y', provider: 'openvibe' } },
            }, 't');
            assert.equal(receipt.cost_usd, 0.05, 'the receipt total cost (receiptOf shape) reaches Report');
            const receiptString = buildActorReport({ ...base, receipt: { cost: { usd: '$0.07' }, model: null } }, 't');
            assert.equal(receiptString.cost_usd, 0.07, 'a string receipt cost parses too');
            assert.deepEqual(receiptString.models, [], 'no receipt model and no row model: no models named');
            assert.deepEqual(receipt.models, [{ id: 'muse-y', provider: 'openvibe' }], 'the receipt model (id + provider) wins');
            const zero = buildActorReport({ ...base, cost_usd: '$0.000' }, 't');
            assert.equal(zero.cost_usd, null, 'a zero cost is no cost to report');
        });

        await check('client: transient failures retry with backoff; a 4xx answers at once', async () => {
            let posts = 0;
            const flaky = createReportClient({
                config: { oauth: { clientId: 'actor', clientSecret: 's' }, networkInternalUrl: 'http://net.test', reportInternalUrl: 'http://report.test' },
                fetchImpl: async (url) => {
                    if (String(url).endsWith('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
                    posts += 1;
                    return posts < 3
                        ? { ok: false, status: 503, json: async () => ({}), text: async () => 'down' }
                        : { ok: true, status: 201, json: async () => ({ id: 'rep_1' }) };
                },
                retryDelayMs: () => 1,
            });
            const sent = await flaky.send({ source: 'actor' });
            assert.equal(sent.id, 'rep_1');
            assert.equal(posts, 3, 'two 503s then success: three attempts');

            let posts4xx = 0;
            const refused = createReportClient({
                config: { oauth: { clientId: 'actor', clientSecret: 's' }, networkInternalUrl: 'http://net.test', reportInternalUrl: 'http://report.test' },
                fetchImpl: async (url) => {
                    if (String(url).endsWith('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
                    posts4xx += 1;
                    return { ok: false, status: 422, json: async () => ({}), text: async () => 'bad shape' };
                },
                retryDelayMs: () => 1,
            });
            await assert.rejects(() => refused.send({ source: 'actor' }), /422/);
            assert.equal(posts4xx, 1, 'a 4xx is not retried');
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
            await t.ctx.engine.flushReports();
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
            await t.ctx.engine.flushReports();
            assert.equal(sent.length, 2, 'the failing send was attempted and swallowed');
            assert.equal(sent[1].outcome, 'failed');
            assert.equal(sent[1].stopped_because, 'boom');

            // A cancelled task reports stopped (the person stopped it — still reportable, not private).
            failSends = false;
            const cancelId = await insert('Stop me');
            await t.ctx.engine.setState(cancelId, 'cancelled', { finished_at: t.ctx.s.iso() });
            await t.ctx.engine.flushReports();
            assert.equal(sent.length, 3, 'a cancelled task sends its report');
            assert.equal(sent[2].outcome, 'stopped');

            // A private task through the engine sends nothing at all.
            const privId = await insert('Secret errand');
            await store.updateTask(t.ctx.s, privId, { mode: 'private' });
            await t.ctx.engine.setState(privId, 'succeeded', { result: { answer: 'quiet' }, finished_at: t.ctx.s.iso() });
            await t.ctx.engine.flushReports();
            assert.equal(sent.length, 3, 'a private task sends no report');
        } finally {
            await t.close();
        }
    });

    await check('engine hook: a stalled Report never delays the task ending; boot recovery sends for tasks it fails', async () => {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        const sent = [];
        let releaseSend = null;
        let sendCount = 0;
        let firstSendSettled = false;
        const stallClient = {
            send(payload) {
                sent.push(payload);
                sendCount += 1;
                if (sendCount > 1) return Promise.resolve({ id: 'srp_fast' });
                return new Promise((resolve) => { releaseSend = () => { firstSendSettled = true; resolve({ id: 'srp_stall' }); }; });
            },
        };
        const t = await boot({ reportClient: stallClient });
        try {
            const u = t.network.addUser('stall');
            const id = t.ctx.s.newId('tsk');
            await store.insertTask(t.ctx.s, {
                id, requester: `user:${u.subject}`, task: 'Stall behind me', mode: 'balanced',
                budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso(),
            });
            await t.ctx.engine.setState(id, 'succeeded', { result: { answer: 'done' }, finished_at: t.ctx.s.iso() });
            assert.equal(firstSendSettled, false, 'setState returned while the send is still stalled — it did not wait for the network');
            // The row is ended and the stream closed even though the report has not landed.
            const row = await store.getTask(t.ctx.s, id);
            assert.equal(row.state, 'succeeded');
            assert.equal(sent.length, 1, 'the send was kicked off in the background');
            releaseSend();
            await t.ctx.engine.flushReports();

            // Boot recovery: a task left running/interrupted is failed by resumeInterrupted — its report goes out too.
            const orphan = t.ctx.s.newId('tsk');
            await store.insertTask(t.ctx.s, {
                id: orphan, requester: `user:${u.subject}`, task: 'Left mid-run', mode: 'balanced', state: 'running',
                budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso(),
            });
            // The stalled client resolved its one promise; later sends resolve immediately here.
            const recovered = await t.ctx.engine.resumeInterrupted();
            await t.ctx.engine.flushReports().catch(() => {});
            assert.ok(recovered.failed.includes(orphan), 'recovery failed the orphaned task');
            const orphanReport = sent.find((p) => p.task && p.task.ref === orphan);
            assert.ok(orphanReport, 'boot recovery sent the orphan\'s report');
            assert.equal(orphanReport.outcome, 'failed');
        } finally {
            if (releaseSend) releaseSend();
            await t.close();
        }
    });

    await done();
})().catch((err) => { console.error(err); process.exit(1); });
