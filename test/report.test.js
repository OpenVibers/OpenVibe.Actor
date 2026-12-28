'use strict';
/** The Actor session-report producer (item 30): builder shape + the Report client's token/POST contract,
 *  both against fake fetch — no network, no boot. check() throughout so failures count (done() exits 1). */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { createReportClient, buildActorReport, REPORT_SKIPPED } = require('../server/report');
const OWNER = 'usr_' + '0'.repeat(25) + '1';
const REPORT = 'rps_' + '0'.repeat(25) + '1';

/** A Report stand-in whose POSTs wait until open(): `reached` settles once a delivery is under way. */
function heldReport() {
    const sent = [];
    let open;
    const opened = new Promise((resolve) => { open = resolve; });
    let reach;
    const reached = new Promise((resolve) => { reach = resolve; });
    const client = { async send(payload) { sent.push(payload); reach(); await opened; return { id: REPORT }; }, withdraw: async () => true };
    return { client, sent, reached, open };
}

(async () => {
    {
        await check('buildActorReport: a succeeded standalone task becomes one actor report', async () => {
            const row = {
                id: 'tsk_01', requester: 'user:' + OWNER, task: 'Summarize the inbox', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', started_at: '2026-12-20T00:00:05.000Z', finished_at: '2026-12-20T00:02:05.000Z',
                result: { answer: 'Three letters matter.', tests: { passed: 4, failed: 0 } }, model: 'muse-x',
            };
            const body = buildActorReport(row, '2026-12-20T00:03:00.000Z', 'public');
            assert.equal(body.source, 'actor');
            assert.equal(body.owner, OWNER, 'owner is the bare subject');
            assert.equal(body.task.ref, 'tsk_01');
            assert.equal(body.outcome, 'done');
            assert.equal(body.summary, 'Three letters matter.');
            assert.equal(body.worked_seconds, 120);
            assert.deepEqual(body.models, ['muse-x'], 'the row model is a model id string, as Report stores it');
            assert.equal(body.visibility, 'public', 'the effective public audience is named explicitly');
            assert.equal(body.timeline[0].status, 'passed');
            assert.deepEqual(body.timeline[0].tests, { passed: 4, failed: 0 });
            assert.deepEqual(body.proof.tests, { passed: 4, failed: 0 });
        });

        await check('buildActorReport: failed and cancelled map to failed/stopped with reasons kept', async () => {
            const base = {
                id: 'tsk_02', requester: 'user:' + OWNER, task: 'Do a thing', created_at: '2026-12-20T00:00:00.000Z',
                started_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: null, model: null,
            };
            const failed = buildActorReport({ ...base, state: 'failed', error_detail: 'the tool timed out' }, '2026-12-20T00:02:00.000Z', 'public');
            assert.equal(failed.outcome, 'failed');
            assert.equal(failed.stopped_because, 'the tool timed out');
            assert.equal(failed.summary, 'the tool timed out');
            assert.equal(failed.timeline[0].status, 'failed');
            const stopped = buildActorReport({ ...base, state: 'cancelled' }, '2026-12-20T00:02:00.000Z', 'link');
            assert.equal(stopped.outcome, 'stopped');
            assert.equal(stopped.timeline[0].status, 'skipped');
            assert.equal(stopped.summary, 'Task finished.');
        });

        await check('buildActorReport: a succeeded run whose Codes hand-off is not finished is never reported as done', async () => {
            const base = {
                id: 'tsk_03', requester: 'user:' + OWNER, task: 'Fix the build on my machine', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', started_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:05:00.000Z', model: 'muse-x',
            };
            const handoff = { to: 'codes', state: 'running', task_id: null, url: 'https://openvibe.codes/tasks/x' };
            const body = buildActorReport({ ...base, result: { answer: 'Your machine took it.', unfinished: true, handoff } }, '2026-12-20T00:06:00.000Z', 'public');
            assert.equal(body.outcome, 'stopped', 'a deadline is not success (tasks/handoff.js)');
            assert.equal(body.timeline[0].status, 'started', 'the step is still under way on the machine');
            assert.match(body.stopped_because, /^Not finished\. Your machine is still working on it\./);
            assert.equal(body.summary, 'Your machine took it.');
            const finished = buildActorReport({ ...base, result: { answer: 'Done on your machine.' } }, '2026-12-20T00:06:00.000Z', 'public');
            assert.equal(finished.outcome, 'done', 'a finished hand-off stays done');
            assert.equal(finished.timeline[0].status, 'passed');
            assert.equal('stopped_because' in finished, false);
        });

        await check('buildActorReport: a Private task or a non-user requester produces NO report (privacy gate)', async () => {
            const base = {
                id: 'tsk_priv', requester: 'user:' + OWNER, task: 'Secret errand', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: { answer: 'done quietly' },
            };
            assert.equal(buildActorReport({ ...base, mode: 'private' }, 't', 'public'), null, 'mode private sends nothing');
            assert.equal(buildActorReport({ ...base, visibility: 'private' }, 't', 'public'), null, 'visibility private sends nothing');
            assert.equal(buildActorReport({ ...base, requester: 'agent:main' }, 't', 'public'), null, 'an agent requester has no owner to report to');
            assert.equal(buildActorReport({ ...base, requester: 'app:connector' }, 't', 'public'), null, 'an app requester sends nothing');
            assert.equal(buildActorReport({ ...base, requester: 'svc:system' }, 't', 'public'), null, 'a service requester sends nothing');
            assert.equal(buildActorReport({ ...base, state: 'running' }, 't', 'public'), null, 'an unfinished task sends nothing');
            // The EFFECTIVE sharing audience decides, never the task row: private/people/unknown send
            // nothing (Report would widen an unnamed audience to the owner's Report-side default).
            assert.equal(buildActorReport(base, 't', 'private'), null, 'effective Only-me sends nothing');
            assert.equal(buildActorReport(base, 't', 'people'), null, 'effective Specific-people sends nothing');
            assert.equal(buildActorReport(base, 't', 'unknown'), null, 'an unknown audience sends nothing (fail closed)');
            assert.equal(buildActorReport(base, 't', undefined), null, 'no audience resolved sends nothing');
            assert.equal(buildActorReport({ ...base, visibility: 'everyone' }, 't', 'private'), null, 'row visibility everyone cannot widen an effective private audience');
            assert.equal(buildActorReport(base, 't', 'public').visibility, 'public', 'effective public is named public');
            assert.equal(buildActorReport(base, 't', 'link').visibility, 'unlisted', 'effective link is named unlisted');
        });

        await check('buildActorReport: the stored string cost and the receipt cost/model both reach Report', async () => {
            const base = {
                id: 'tsk_cost', requester: 'user:' + OWNER, task: 'Costed work', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: { answer: 'ok' },
            };
            const stored = buildActorReport({ ...base, cost_usd: '$0.025' }, 't', 'public');
            assert.equal(stored.cost_usd, 0.025, 'the stored "$0.025" string parses (it used to send null)');
            const receipt = buildActorReport({
                ...base,
                receipt: { cost: { usd: 0.05, tokens: 1200, seconds: 3.5 }, model: { id: 'muse-y', provider: 'openvibe' } },
            }, 't', 'public');
            assert.equal(receipt.cost_usd, 0.05, 'the receipt total cost (receiptOf shape) reaches Report');
            const receiptString = buildActorReport({ ...base, receipt: { cost: { usd: '$0.07' }, model: null } }, 't', 'public');
            assert.equal(receiptString.cost_usd, 0.07, 'a string receipt cost parses too');
            assert.deepEqual(receiptString.models, [], 'no receipt model and no row model: no models named');
            assert.deepEqual(receipt.models, ['muse-y'], 'the receipt model wins, as its id string');
            // Model extraction never stringifies an object, and a result-only model still reports.
            const resultOnly = buildActorReport({ ...base, result: { answer: 'ok', model: 'muse-result' } }, 't', 'public');
            assert.deepEqual(resultOnly.models, ['muse-result'], 'a model present only in the result reports');
            const resultObject = buildActorReport({ ...base, result: { answer: 'ok', model: { id: 'muse-obj', provider: 'acme' } } }, 't', 'public');
            assert.deepEqual(resultObject.models, ['muse-obj'], 'a result model object reports its id');
            const objectId = buildActorReport({ ...base, model: { id: { nested: true } }, result: { answer: 'ok', model: 'muse-fallback' } }, 't', 'public');
            assert.deepEqual(objectId.models, ['muse-fallback'], 'an object-valued model id never becomes [object Object]');
            const noModel = buildActorReport({ ...base, model: { id: { nested: true } }, result: { answer: 'ok' } }, 't', 'public');
            assert.deepEqual(noModel.models, [], 'no usable model anywhere reports none');
        });

        await check('point 2: models are strings and a known $0 stays 0, so Report stores neither [object Object] nor unknown', async () => {
            const contracts = require('openvibe-contracts');
            // Report's cleanBody (OpenVibe.Report server/session-reports.js): models map through String(), cost is
            // stored as given and null reads as unknown.
            const reportStores = (b) => ({
                models: (Array.isArray(b.models) ? b.models : []).map((m) => String(m).slice(0, 120)).filter(Boolean),
                cost_usd: b.cost_usd != null && Number.isFinite(Number(b.cost_usd)) ? Number(b.cost_usd) : null,
            });
            const base = {
                id: 'tsk_free', requester: 'user:' + OWNER, task: 'Free work', state: 'succeeded',
                created_at: '2026-12-20T00:00:00.000Z', finished_at: '2026-12-20T00:01:00.000Z', result: { answer: 'ok' },
            };
            const metered = buildActorReport({ ...base, cost_usd: 0, receipt: { cost: { usd: 0 }, model: { id: 'muse-free', provider: 'openvibe' } } }, '2026-12-20T00:02:00.000Z', 'public');
            assert.deepEqual(contracts.validate('report.session-write-request@1', metered).errors, [], 'the payload is a valid report.session-write-request@1');
            assert.deepEqual(reportStores(metered), { models: ['muse-free'], cost_usd: 0 }, 'Report stores the model id and a known $0');
            assert.equal(metered.timeline[0].cost_usd, 0, 'the step keeps the known $0 too');
            assert.equal(buildActorReport({ ...base, cost_usd: '$0.000' }, 't', 'public').cost_usd, 0, 'a stored "$0.000" is a known $0');
            assert.equal(buildActorReport({ ...base, cost_usd: null }, 't', 'public').cost_usd, null, 'no metered figure at all stays unknown');
            assert.equal(buildActorReport({ ...base, cost_usd: -1 }, 't', 'public').cost_usd, null, 'a negative figure is not a cost');
            const failed = buildActorReport({ ...base, state: 'failed', error_detail: 'the tool timed out', cost_usd: 0.01, model: 'muse-x' }, '2026-12-20T00:02:00.000Z', 'link');
            assert.deepEqual(contracts.validate('report.session-write-request@1', failed).errors, [], 'a failed task\'s payload is valid too');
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
                return { id: REPORT };
            },
        };
        let now = Date.now();
        const t = await boot({ reportClient: fakeClient, now: () => now });
        try {
            t.ctx.engine.setSharing({ AUDIENCES: ['public', 'link', 'people', 'private'], audienceOf: async () => 'public', defaultOf: async () => 'private' });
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
            // The earlier failed delivery is still pending and retries on this drain (durable outbox).
            failSends = false;
            now += 2000;
            const cancelId = await insert('Stop me');
            await t.ctx.engine.setState(cancelId, 'cancelled', { finished_at: t.ctx.s.iso() });
            await t.ctx.engine.flushReports();
            assert.equal(sent.length, 4, 'the cancelled task sends, and the failed delivery retries');
            assert.equal(sent[2].outcome, 'failed', 'the retried delivery is the failed task\'s');
            assert.equal(sent[3].outcome, 'stopped', 'a cancelled task reports stopped');

            // A private task through the engine sends nothing at all.
            const privId = await insert('Secret errand');
            await store.updateTask(t.ctx.s, privId, { mode: 'private' });
            await t.ctx.engine.setState(privId, 'succeeded', { result: { answer: 'quiet' }, finished_at: t.ctx.s.iso() });
            await t.ctx.engine.flushReports();
            assert.equal(sent.length, 4, 'a private task sends no report');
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
                if (sendCount > 1) return Promise.resolve({ id: REPORT });
                return new Promise((resolve) => { releaseSend = () => { firstSendSettled = true; resolve({ id: REPORT }); }; });
            },
        };
        const t = await boot({ reportClient: stallClient });
        try {
            t.ctx.engine.setSharing({ AUDIENCES: ['public', 'link', 'people', 'private'], audienceOf: async () => 'public', defaultOf: async () => 'private' });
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
            for (let i = 0; !releaseSend && i < 100; i++) await new Promise((done) => setTimeout(done, 10));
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

    await check('Report model priority: nested receipt, actual result, then requested; metered cost wins', async () => {
        const { receiptOf } = require('../server/tasks/engine');
        const row = { id: 'fixture', requester: 'user:' + OWNER, state: 'succeeded', model: 'requested',
            result: { model: { name: 'actual', provider: 'sample' } }, cost_usd: '$0.025' };
        assert.deepEqual(buildActorReport(row, 't', 'public').models, ['actual']);
        const receipt = { model: { id: { model: 'used', provider: 'metered' } }, cost: { usd: 0.8 } };
        const body = buildActorReport({ ...row, receipt }, 't', 'link');
        assert.deepEqual(body.models, ['used']);
        assert.equal(body.cost_usd, 0.025);
        assert.equal(buildActorReport({ ...row, requester: 'user:unverified' }, 't', 'public'), null);
        assert.deepEqual(receiptOf([{ rung: 'plan', model: { id: 'provider-model' }, provider: 'sample', usd: 0.025 }]).model,
            { id: 'provider-model', provider: 'sample' });
        // Main's per-model list (plan 249) reads the same normalised id: one entry under the string, never an object id.
        const listed = receiptOf([
            { rung: 'plan', model: { id: 'provider-model' }, provider: 'sample', tokens: 5, usd: 0.025 },
            { rung: 'key', model: 'provider-model', provider: 'sample', tokens: 5, usd: 0.01 },
        ]).models;
        assert.deepEqual(listed.map((m) => [m.id, m.provider, m.calls, m.rungs]), [['provider-model', 'sample', 2, ['plan', 'key']]]);
        // Main's folded rule (plan 249, #1059): a folded call never names the answer by itself, and when no kept call names a
        // model the newest folded one does (latestFolded). That one is normalised the same way, never '[object Object]'.
        const { noteCall } = require('../server/runtime/receipt-calls');
        // A (named as an object), B, then A again, then 500 calls that name no model: the newest named call was A.
        const nested = { id: 'provider-model' };
        const long = [];
        for (const model of [nested, 'other-model', nested]) noteCall(long, { rung: 'plan', model, provider: 'sample', tokens: 1, usd: 0, ms: 0 });
        for (let i = 0; i < 500; i++) noteCall(long, { rung: 'machine', provider: 'machine', model: '', tokens: 1, usd: 0, ms: 0 });
        assert.ok(long[0].folded && long[1].folded, 'the named calls were folded');
        const folded = receiptOf(long);
        assert.deepEqual(folded.model, { id: 'provider-model', provider: 'sample' }, 'the newest named call, its id a string');
        assert.deepEqual(folded.models.map((m) => [m.id, m.provider, m.calls]), [['provider-model', 'sample', 2], ['other-model', 'sample', 1]]);
    });

    await check('client: expiry, bounded 401 refresh, and current sharing before every attempt', async () => {
        const wall = Date.now;
        let now = wall();
        let tokens = 0;
        let refreshed = false;
        let refuse = false;
        const posts = [];
        const config = { oauth: { clientId: 'actor', clientSecret: 'fake' }, networkInternalUrl: 'http://net.test', reportInternalUrl: 'http://report.test' };
        const c = createReportClient({ config, retryDelayMs: () => 0, fetchImpl: async (url, init) => {
            if (url.endsWith('/oauth/token')) {
                const form = new URLSearchParams(init.body);
                assert.equal(form.get('grant_type'), 'client_credentials');
                assert.equal(form.get('audience'), 'openvibe.report');
                assert.equal(form.get('scope'), 'report.session.write');
                return Response.json({ access_token: 'fixture-' + (++tokens), expires_in: 300 });
            }
            const body = JSON.parse(init.body);
            posts.push([init.headers.Authorization, body.visibility]);
            if (refuse || refreshed) { refreshed = false; return Response.json({}, { status: 401 }); }
            return Response.json({ id: REPORT });
        } });
        Date.now = () => now;
        try {
            await c.send({ visibility: 'public' });
            now += 300_001;
            await c.send({ visibility: 'public' });
            assert.deepEqual(posts.slice(0, 2), [['Bearer fixture-1', 'public'], ['Bearer fixture-2', 'public']]);
            refreshed = true;
            let reads = 0;
            await c.send({}, { authorize: async () => ({ visibility: reads++ ? 'unlisted' : 'public' }) });
            assert.deepEqual(posts.slice(2), [['Bearer fixture-2', 'public'], ['Bearer fixture-3', 'unlisted']]);
            refuse = true;
            await assert.rejects(c.send({ visibility: 'public' }), (err) => err.status === 401);
            assert.equal(posts.length, 6, 'two 401s stop rather than looping');
            assert.equal(await c.send({}, { authorize: async () => null }), REPORT_SKIPPED);
            assert.equal(posts.length, 6, 'no POST after sharing is revoked');
            let finishToken;
            let allow = true;
            const slow = createReportClient({ config, fetchImpl: async (url) => {
                assert.ok(url.endsWith('/oauth/token'), 'no report POST while the owner has removed sharing');
                return new Promise((resolve) => { finishToken = resolve; });
            } });
            const pending = slow.send({}, { authorize: async () => allow ? { visibility: 'public' } : null });
            allow = false;
            finishToken(Response.json({ access_token: 'fixture-delayed', expires_in: 300 }));
            assert.equal(await pending, REPORT_SKIPPED);
        } finally { Date.now = wall; }
    });

    await check('durable delivery: real sharing, lookup retries, valid acknowledgments and erasure', async () => {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        let time = Date.now();
        let mode = 'down';
        let unknown = 0;
        const posted = [];
        const accepted = new Set();
        const client = { async send(payload) {
            posted.push(payload);
            if (mode === 'down') throw Error('stand-in down');
            accepted.add(payload.task.ref); // Report's durable unique key is source + task.ref
            if (mode === 'bad-id') return { id: {} };
            return { id: REPORT };
        } };
        const t = await boot({ reportClient: client, now: () => time });
        const { s, engine, sharing } = t.ctx;
        const owner = 'user:' + t.network.addUser('report-owner').subject;
        const outbox = () => s.db.many('SELECT id AS task_id, report_attempts AS attempts FROM tasks WHERE report_due_at IS NOT NULL ORDER BY id');
        const task = async (name, state = 'queued') => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: owner, task: name, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso(), state });
            return id;
        };
        try {
            await sharing.setDefault(owner, 'public');
            const missing = await task('missing share stays private');
            await engine.setState(missing, 'succeeded', { result: { answer: 'not shared' } });
            await engine.flushReports();
            assert.equal(posted.length, 0);
            const narrowed = await task('public before queue');
            const erased = await task('will be erased');
            const downgraded = await task('will become link');
            const removed = await task('will lose share row');
            for (const id of [narrowed, erased, downgraded, removed]) {
                await sharing.register(owner, id, 'public');
                await engine.setState(id, 'succeeded', { result: { answer: 'test only' } });
                await engine.flushReports();
            }
            assert.equal((await outbox()).length, 4);
            await s.db.query("UPDATE shares SET audience = 'people' WHERE resource_id = $1", [narrowed]);
            await s.db.query("UPDATE shares SET audience = 'link' WHERE resource_id = $1", [downgraded]);
            await s.db.query("DELETE FROM shares WHERE resource_id = $1", [removed]);
            await s.db.query('DELETE FROM tasks WHERE id = $1', [erased]);
            assert.ok(!(await outbox()).some((r) => r.task_id === erased), 'task deletion cascades immediately');
            mode = 'bad-id'; time += 2000;
            engine.setSharing({ audienceOf: async (id) => { if (id === downgraded && unknown++ < 2) throw Error('stand-in lookup failure'); return sharing.audienceOf(id); } });
            await engine.flushReports();
            assert.deepEqual((await outbox()).map((r) => r.task_id), [downgraded], 'only the unresolved, still-existing outbox reference remains');
            time += 4000; await engine.flushReports();
            assert.equal((await outbox()).length, 1, 'second lookup failure still pending');
            time += 8000; await engine.flushReports();
            assert.equal((await outbox()).length, 1, 'truthy malformed ack does not delete');
            assert.equal(posted.at(-1).task.ref, downgraded);
            assert.equal(posted.at(-1).visibility, 'unlisted');
            const stop = engine.startReportJobs(5);
            try {
                mode = 'ok'; time += 16_000;
                for (let i = 0; (await outbox()).length && i < 100; i++) await new Promise((done) => setTimeout(done, 10));
                assert.equal((await outbox()).length, 0, 'the periodic drain delivered without another task ending');
                assert.equal(accepted.size, 1, 'retry used the same report reference');
            } finally { stop(); }
        } finally { await t.close(); }
    });

    await check('point 3: the pending report is written with the state itself, so no report write can fail after the effects went out', async () => {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        const t = await boot({ reportClient: { send: async () => new Promise(() => {}), withdraw: async () => true } });
        const { s, engine } = t.ctx;
        const owner = 'user:' + t.network.addUser('atomic').subject;
        const insert = async () => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: owner, task: 'fixture', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
            await store.updateTask(s, id, { state: 'running' });
            return id;
        };
        // Any statement that writes report bookkeeping on its own fails, as the review's fixture made it.
        const query = s.db.query;
        s.db.query = function (sql, ...rest) {
            if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(String(sql)) && /report_outbox|report_copies/.test(String(sql))) throw Error('fixture report write failed');
            return query.call(this, sql, ...rest);
        };
        try {
            engine.setSharing({ audienceOf: async () => 'public' });
            const id = await insert();
            await engine.setState(id, 'succeeded', { result: { answer: 'done' }, finished_at: s.iso() });
            const row = await store.getTask(s, id);
            const ends = (await store.eventsAfter(s, id, 0)).filter((e) => e.kind === 'end');
            assert.deepEqual(ends.map((e) => e.state), ['succeeded'], 'one success event');
            assert.equal(row.state, 'succeeded', 'the state the success event announced is the state saved');
            assert.ok(row.report_due_at, 'and its report is due, in the same row');

            const orphan = await insert();
            const recovered = await engine.resumeInterrupted();
            assert.ok(recovered.failed.includes(orphan), 'boot recovery fails the orphan');
            const failed = await store.getTask(s, orphan);
            assert.equal(failed.state, 'failed');
            assert.ok(failed.report_due_at, 'boot recovery marks its report due in the same statement');
        } finally {
            s.db.query = query;
            await t.close();
        }
    });

    // Merged with main's attempt fence (plan 18, AW-06, #1008): the report mark rides on the fenced UPDATE, so an older
    // run still finishing after a newer attempt started marks no report and sends nothing; the newer attempt's end does.
    await check('a stale attempt ends nothing and marks no report; the attempt the row counts marks it', async () => {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        const sent = [];
        const t = await boot({ reportClient: { send: async (body) => { sent.push(body); return { id: 'rep_' + sent.length }; }, withdraw: async () => true } });
        const { s, engine } = t.ctx;
        try {
            engine.setSharing({ audienceOf: async () => 'public' });
            const owner = 'user:' + t.network.addUser('fenced').subject;
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: owner, task: 'fenced', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
            await store.updateTask(s, id, { state: 'running', resumes: 1 });
            await engine.setState(id, 'succeeded', { attempt: 0, result: { answer: 'late, from the old run' }, finished_at: s.iso() });
            await engine.flushReports();
            const kept = await store.getTask(s, id);
            assert.equal(kept.state, 'running', 'the old attempt did not end the task');
            assert.equal(kept.report_due_at, null, 'and marked no report');
            assert.equal(sent.length, 0, 'and nothing went to Report');
            await engine.setState(id, 'succeeded', { attempt: 1, result: { answer: 'from the newer run' }, finished_at: s.iso() });
            const ended = await store.getTask(s, id);
            assert.equal(ended.state, 'succeeded');
            assert.ok(ended.report_due_at, 'the attempt the row counts marks its report due with its end');
        } finally { await t.close(); }
    });

    // Merged with main's AW-06 boot recovery (#886): a task failed at boot keeps the words that say why it was not
    // continued, and its report is still marked due in that same statement and carries those words, with and without
    // a checkpoint key.
    for (const key of [null, require('crypto').randomBytes(32).toString('hex')]) {
        await check(`boot recovery (${key ? 'checkpoints on' : 'checkpoints off'}): the AW-06 reason is saved and reported`, async () => {
            const { boot } = require('./helpers/boot');
            const store = require('../server/tasks/store');
            const { RECOVERY } = require('../server/runtime/checkpoint-state');
            const { client, sent, reached, open } = heldReport();
            const t = await boot({ reportClient: client, env: key ? { ACTOR_CHECKPOINT_KEY: key } : {} });
            const { s, engine } = t.ctx;
            const owner = 'user:' + t.network.addUser(key ? 'aw06on' : 'aw06off').subject;
            try {
                engine.setSharing({ audienceOf: async () => 'public' });
                const id = s.newId('tsk');
                await store.insertTask(s, { id, requester: owner, task: 'Left mid-run', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
                await store.updateTask(s, id, { state: 'running' });
                const recovered = await engine.resumeInterrupted();
                assert.ok(recovered.failed.includes(id), 'boot recovery fails the started task with no saved step');
                // The delivery boot recovery started runs on its own: read the row while it is mid-POST (on PostgreSQL it
                // could otherwise be acknowledged before this read; on PGlite it was not, so only test-pg went red).
                const drained = engine.flushReports();
                await Promise.race([reached, drained]);
                const row = await store.getTask(s, id);
                assert.equal(row.state, 'failed');
                assert.equal(row.error_detail, RECOVERY.absent, 'main\'s reason, not the old generic restart words');
                assert.ok(row.report_due_at, 'its report is marked due with the failure');
                open();
                await drained;
                await engine.flushReports();
                const report = sent.find((p) => p.task && p.task.ref === id);
                assert.ok(report, 'the recovered task is reported');
                assert.equal(report.outcome, 'failed');
                assert.equal(report.stopped_because, RECOVERY.absent, 'the report says why it was not continued');
                assert.equal(await s.db.value('SELECT count(*)::int FROM tasks WHERE report_due_at IS NOT NULL'), 0, 'delivered and acknowledged');
            } finally {
                await t.close();
            }
        });
    }

    // Merged with main's AW-05 restart rule (#885): a run that had handed work to the person's machine is not failed at
    // boot, it keeps its Codes link as not finished. Its report follows that rule: never "failed, interrupted", never
    // "done", but stopped with the step still under way, with and without a checkpoint key.
    for (const key of [null, require('crypto').randomBytes(32).toString('hex')]) {
        await check(`boot recovery (${key ? 'checkpoints on' : 'checkpoints off'}): a run handed to the machine keeps its link and is reported not finished`, async () => {
            const { boot } = require('./helpers/boot');
            const store = require('../server/tasks/store');
            const { client, sent, reached, open } = heldReport();
            const t = await boot({ reportClient: client, env: key ? { ACTOR_CHECKPOINT_KEY: key } : {} });
            const { s, engine } = t.ctx;
            const owner = 'user:' + t.network.addUser(key ? 'aw05on' : 'aw05off').subject;
            const codesTask = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
            const page = `https://openvibe.codes/run/tasks/${codesTask}`;
            try {
                engine.setSharing({ audienceOf: async () => 'public' });
                const id = s.newId('tsk');
                await store.insertTask(s, { id, requester: owner, task: 'Fix the README on my machine', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
                await store.updateTask(s, id, { state: 'running' });
                await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'codes.task.start', text: `Sent to your machine: ${page}` });
                const recovered = await engine.resumeInterrupted();
                assert.ok(recovered.linked.includes(id) && !recovered.failed.includes(id), 'main\'s rule: the linked run is kept, not failed');
                // The delivery boot recovery started runs on its own: read the row while it is mid-POST (on PostgreSQL it
                // could otherwise be acknowledged before this read; on PGlite it was not, so only test-pg went red).
                const drained = engine.flushReports();
                await Promise.race([reached, drained]);
                const row = await store.getTask(s, id);
                assert.equal(row.state, 'succeeded');
                assert.equal(row.result.unfinished, true);
                assert.ok(row.report_due_at, 'its report is marked due with the state');
                open();
                await drained;
                await engine.flushReports();
                const report = sent.find((p) => p.task && p.task.ref === id);
                assert.ok(report, 'the kept run is reported');
                assert.equal(report.outcome, 'stopped', 'not done: the work may still run on the machine');
                assert.equal(report.timeline[0].status, 'started');
                assert.match(report.stopped_because, /^Not finished\. It is not known right now whether your machine finished it\./);
                assert.equal(await s.db.value('SELECT count(*)::int FROM tasks WHERE report_due_at IS NOT NULL'), 0, 'delivered and acknowledged');
            } finally {
                await t.close();
            }
        });
    }

    await check('durable delivery: mid-drain arrivals and a 51-row batch do not strand', async () => {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        let release, entered;
        const first = new Promise((resolve) => { entered = resolve; });
        const seen = [];
        const client = { async send(payload) {
            seen.push(payload.task.ref);
            if (seen.length === 1) { entered(); await new Promise((resolve) => { release = resolve; }); }
            return { id: REPORT };
        }, withdraw: async () => true };
        const t = await boot({ reportClient: client });
        const { s, engine } = t.ctx;
        const owner = 'user:' + t.network.addUser('fair').subject;
        const insert = async (state = 'running') => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: owner, task: 'fixture', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
            await store.updateTask(s, id, { state });
            return id;
        };
        try {
            engine.setSharing({ audienceOf: async () => 'public' });
            await insert();
            await engine.resumeInterrupted();
            await Promise.race([first, require('node:timers/promises').setTimeout(2000, null, { ref: false }).then(() => { throw Error('no recovered report delivery'); })]);
            const late = await insert();
            await engine.setState(late, 'cancelled');
            await s.tx(async () => {
                for (let i = 0; i < 51; i++) await store.updateTask(s, await insert('succeeded'), { report_due_at: s.iso() });
            });
            release();
            await engine.flushReports();
            assert.equal(new Set(seen).size, 53);
            assert.ok(seen.includes(late));
            assert.equal(await s.db.value('SELECT count(*)::int FROM tasks WHERE report_due_at IS NOT NULL'), 0);
        } finally {
            if (release) release();
            await t.close();
        }
    });

    /**
     * Point 1. A stand-in OpenVibe.Report with its real write rule: first-come per (source, task ref), a repeat
     * answers the copy it holds with that copy's audience. `lose` stores the copy and then drops the answer.
     */
    function standInReport({ withdrawRoute = true } = {}) {
        const copies = new Map();
        const state = { lose: false, withdrawals: 0, copies };
        let n = 0;
        const client = createReportClient({
            config: { oauth: { clientId: 'actor', clientSecret: 'fixture' }, networkInternalUrl: 'http://net.test', reportInternalUrl: 'http://report.test' },
            retryDelayMs: () => 0,
            fetchImpl: async (url, init) => {
                if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-token', expires_in: 300 });
                const body = JSON.parse(init.body);
                if (url.endsWith('/internal/session-reports/withdraw')) {
                    if (!withdrawRoute) return new Response('<h1>Not Found</h1>', { status: 404, headers: { 'Content-Type': 'text/html' } });
                    state.withdrawals += 1;
                    return Response.json({ withdrawn: copies.delete(body.task_ref) });
                }
                const had = copies.get(body.task.ref);
                if (!had) copies.set(body.task.ref, { id: 'rps_' + String(++n).padStart(26, '0'), visibility: body.visibility });
                if (state.lose) throw new TypeError('fetch failed: the answer was lost');
                return Response.json({ id: copies.get(body.task.ref).id, created: !had }, { status: had ? 200 : 201 });
            },
        });
        return { client, state };
    }

    async function lostAnswerFixture(report) {
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        let time = Date.now();
        const t = await boot({ reportClient: report.client, now: () => time });
        const { s, engine, sharing } = t.ctx;
        const owner = 'user:' + t.network.addUser('narrow-' + Math.random().toString(36).slice(2, 8)).subject;
        const ended = async (name) => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: owner, task: name, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
            await sharing.register(owner, id, 'public');
            report.state.lose = true;
            await engine.setState(id, 'succeeded', { result: { answer: 'shared once' }, finished_at: s.iso() });
            await engine.flushReports();
            report.state.lose = false;
            assert.equal(report.state.copies.get(id).visibility, 'public', 'Report saved a public copy whose answer was lost');
            return id;
        };
        const later = async () => { time += 600_000; await engine.flushReports(); };
        return { t, s, store, ended, later, report };
    }

    await check('point 1: after a lost answer, narrowing, unsharing or erasing withdraws Report\'s copy before anything is dropped', async () => {
        const report = standInReport();
        const { t, s, store, ended, later } = await lostAnswerFixture(report);
        try {
            const toLink = await ended('narrowed to link');
            const toMe = await ended('narrowed to only me');
            const toPeople = await ended('narrowed to specific people');
            const unshared = await ended('share removed');
            const erased = await ended('task erased');
            await s.db.query("UPDATE shares SET audience = 'link' WHERE resource_id = $1", [toLink]);
            await s.db.query("UPDATE shares SET audience = 'private' WHERE resource_id = $1", [toMe]);
            await s.db.query("UPDATE shares SET audience = 'people' WHERE resource_id = $1", [toPeople]);
            await s.db.query('DELETE FROM shares WHERE resource_id = $1', [unshared]);
            await s.db.query('DELETE FROM tasks WHERE id = $1', [erased]);
            await later();
            assert.equal(report.state.copies.get(toLink) && report.state.copies.get(toLink).visibility, 'unlisted', 'Link: the public copy was withdrawn and a link copy written');
            for (const id of [toMe, toPeople, unshared, erased]) assert.ok(!report.state.copies.has(id), 'no copy is left at Report for ' + id);
            assert.equal(report.state.withdrawals, 5);
            assert.equal(await s.db.value('SELECT count(*)::int FROM report_copies'), 0, 'every copy settled');
            assert.equal(await s.db.value('SELECT count(*)::int FROM tasks WHERE report_due_at IS NOT NULL'), 0, 'every delivery settled');
            // A copy whose answer arrives settles at once; a repeat of the same audience is the same copy.
            const kept = await ended('stays public');
            await later();
            assert.equal(report.state.copies.get(kept).visibility, 'public');
            assert.equal(await s.db.value('SELECT count(*)::int FROM report_copies'), 0);
            assert.equal(report.state.withdrawals, 5, 'nothing withdrawn when the audience held');
        } finally { await t.close(); }
    });

    await check('point 1: while Report cannot confirm a withdrawal, the copy and the delivery both stay on the books', async () => {
        const report = standInReport({ withdrawRoute: false });
        const { t, s, ended, later } = await lostAnswerFixture(report);
        try {
            const toLink = await ended('narrowed to link');
            const toMe = await ended('narrowed to only me');
            const erased = await ended('task erased');
            await s.db.query("UPDATE shares SET audience = 'link' WHERE resource_id = $1", [toLink]);
            await s.db.query("UPDATE shares SET audience = 'private' WHERE resource_id = $1", [toMe]);
            await s.db.query('DELETE FROM tasks WHERE id = $1', [erased]);
            await later();
            await later();
            assert.equal(report.state.copies.get(toLink).visibility, 'public', 'no link POST went out to be answered with the public copy');
            assert.deepEqual((await s.db.many('SELECT task_id, audience FROM report_copies ORDER BY task_id')).map((r) => [r.task_id, r.audience]),
                [toLink, toMe, erased].sort().map((id) => [id, 'public']), 'every unconfirmed copy is kept to withdraw');
            assert.deepEqual((await s.db.many('SELECT id FROM tasks WHERE report_due_at IS NOT NULL ORDER BY id')).map((r) => r.id),
                [toLink, toMe].sort(), 'the narrowed deliveries stay pending');
        } finally { await t.close(); }
    });

    await check('point 1: the withdraw call confirms only on Report\'s withdrawn answer; session reports are off by default', async () => {
        const calls = [];
        const answers = [Response.json({ withdrawn: true }), Response.json({ withdrawn: false }),
            new Response('<h1>Not Found</h1>', { status: 404 }), Response.json({ error: 'not_found' }, { status: 404 }), Response.json({ ok: true })];
        const c = createReportClient({
            config: { oauth: { clientId: 'actor', clientSecret: 'fixture' }, networkInternalUrl: 'http://net.test', reportInternalUrl: 'http://report.test' },
            fetchImpl: async (url, init) => {
                if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-token', expires_in: 300 });
                calls.push([url, init.method, init.headers.Authorization, JSON.parse(init.body)]);
                return answers.shift();
            },
        });
        assert.equal(await c.withdraw('tsk_a'), true);
        assert.deepEqual(calls[0], ['http://report.test/internal/session-reports/withdraw', 'POST', 'Bearer fixture-token', { source: 'actor', task_ref: 'tsk_a' }]);
        assert.equal(await c.withdraw('tsk_b'), true, 'Report held none: settled');
        for (let i = 0; i < 3; i++) await assert.rejects(c.withdraw('tsk_c'), /did not confirm/);

        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        assert.equal(require('../server/config').load({}).sessionReports, false, 'ACTOR_SESSION_REPORTS is off unless set');
        const t = await boot();
        try {
            const owner = 'user:' + t.network.addUser('switch-off').subject;
            const id = t.ctx.s.newId('tsk');
            await store.insertTask(t.ctx.s, { id, requester: owner, task: 'not reported', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso() });
            await t.ctx.sharing.register(owner, id, 'public');
            await t.ctx.engine.setState(id, 'succeeded', { result: { answer: 'x' }, finished_at: t.ctx.s.iso() });
            assert.equal((await store.getTask(t.ctx.s, id)).report_due_at, null, 'with the switch off nothing is queued');
        } finally { await t.close(); }
    });

    await check('a task row copied in whole, naming no report attempts, is still written, retried and delivered', async () => {
        const { boot } = require('./helpers/boot');
        let time = Date.now();
        let up = false;
        const posted = [];
        const t = await boot({ now: () => time, reportClient: {
            async send(payload, { authorize } = {}) {
                const current = authorize ? await authorize() : payload;
                if (!current) return REPORT_SKIPPED;
                posted.push(current);
                if (!up) throw Error('stand-in down');
                return { id: REPORT };
            },
            withdraw: async () => true,
        } });
        const { s, engine, sharing } = t.ctx;
        try {
            const owner = 'user:' + t.network.addUser('whole-row').subject;
            const id = s.newId('tsk');
            const at = s.iso();
            // The shape the conversation tests use: every column the record does not name is null, report_attempts too.
            await s.db.exec('INSERT INTO tasks SELECT * FROM jsonb_populate_record(NULL::tasks, $1::jsonb)', [JSON.stringify({
                id, requester: owner, task: 'copied whole', mode: 'balanced', state: 'succeeded', budget_task: 0.05, budget_day: 0.5,
                last_seq: 0, webhooks: [], level: 'ask', created_at: at, finished_at: at, result: { answer: 'done' }, report_due_at: at,
            })]);
            await sharing.register(owner, id, 'public');
            await engine.flushReports();
            assert.equal(posted.length, 1);
            const after = await s.db.maybe('SELECT report_attempts, report_due_at FROM tasks WHERE id = $1', [id]);
            assert.equal(after.report_attempts, 1, 'a failed send counts from none, not from null');
            assert.ok(Date.parse(after.report_due_at) > time, 'and backs off');
            up = true; time += 2000;
            await engine.flushReports();
            assert.equal(posted.length, 2);
            assert.equal(await s.db.value('SELECT count(*)::int FROM tasks WHERE id = $1 AND report_due_at IS NOT NULL', [id]), 0, 'delivered and settled');
        } finally { await t.close(); }
    });

    await done();
})().catch((err) => { console.error(err); process.exit(1); });
