'use strict';
/**
 * Plan 249, "Preserve task evidence when switching models": each agent attempt that ends without delivering names why
 * it ended (rate limit or outage, provider refusal, no answer, failed check), and nothing of an attempt is passed to
 * another agent.
 *
 * The shipped app (test/helpers/boot.js: createApp with its production loop and the real adapters) takes the hand-on
 * path only for a pinned, private or code task, each with one eligible agent: there the attempt's end is what the
 * person reads. A bare engine without the loop is the only way to make two adapters take one task, so the hand-off
 * checks use one, with adapters that answer from a script and keep only what the real adapters return.
 *   node test/attempt-notes.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createEngine } = require('../server/tasks/engine');
const store = require('../server/tasks/store');
const { ProviderError } = require('../server/agents/providers');
const { createAdapters } = require('../server/agents/adapters');
const catalog = require('../server/agents/catalog');
const attemptEnd = require('../server/agents/attempt-end');
const configLib = require('../server/config');
const { createModels } = require('../server/runtime/models');

const TASK = 'Explain what a mutex is and when to use one.';
const SAME = { 'sec-fetch-site': 'same-origin' };
const quiet = { log() {}, info() {}, warn() {}, error() {} };

(async () => {
    await check('each way an attempt ends has its own plain reason', () => {
        const of = (err) => attemptEnd.ofError(err).label;
        assert.strictEqual(of(new ProviderError('HTTP 429: Rate limit reached', { status: 429, code: 'actor.provider.rate_limited' })), 'rate limit or outage');
        assert.strictEqual(of(new ProviderError('HTTP 503: upstream down', { status: 503 })), 'rate limit or outage');
        assert.strictEqual(of(new ProviderError('the model did not answer in time', { code: 'actor.provider.unreachable' })), 'rate limit or outage');
        assert.strictEqual(of(new ProviderError('HTTP 400: The response was filtered due to the content management policy', { status: 400 })), 'provider refusal');
        assert.strictEqual(of(new ProviderError('blocked', { upstreamCode: 'content_filter' })), 'provider refusal');
        assert.strictEqual(of(new ProviderError('I can’t help with that.', { code: 'actor.provider.refused' })), 'provider refusal');
        assert.strictEqual(of(new ProviderError('the agent finished without an answer', { code: 'actor.agent.no_answer' })), 'no answer');
        assert.strictEqual(of(new ProviderError('the model provider answered with something that is not JSON')), 'no answer');
        assert.strictEqual(of(new Error('the repository could not be cloned')), 'error');
        // A refused connection is an outage, not the provider refusing the request.
        assert.strictEqual(of(new ProviderError('The task failed: connect ECONNREFUSED 127.0.0.1:5432. https://openvibe.codes/tasks/t1', { code: 'actor.agent.failed' })), 'rate limit or outage');
        assert.strictEqual(of(new Error('the search service could not be reached (connection refused)')), 'rate limit or outage');
        assert.strictEqual(attemptEnd.ofAnswer({ text: 'An answer.' }).label, 'failed check');
        assert.strictEqual(attemptEnd.ofAnswer({ text: '  ' }).label, 'no answer');
    });

    // The shipped app, with the switch the earlier head read set: it changes nothing now (review point 1).
    const t = await boot({ env: { ACTOR_ATTEMPT_NOTES: '1' } });
    const s = t.ctx.s;
    const owner = t.network.addUser('attempt-notes');

    // Every scripted adapter answers from one script and returns only what the real adapters return: the runtime and
    // the open model cite no sources (agents/adapters.js), so none is scripted.
    let script = [];
    const calls = [];
    const agentRun = (agentId) => async (args) => {
        calls.push({ agentId, args });
        const step = script.shift();
        if (!step) throw new Error('no more script');
        for (const tool of step.tools || []) {
            await args.emit({ step: 'tool_call', tool, input: '' });
            if (step.toolText) await args.emit({ step: 'tool_result', tool, text: step.toolText });
        }
        if (step.throws) throw step.throws;
        return { text: step.text, sources: [], ...(step.evidence ? { evidence: step.evidence } : {}), model: `${agentId}-model` };
    };
    let checkReason = 'It gives a release date with no source for it';
    // The checker fails an answer that says FIRST and passes any other.
    const checker = async ({ messages }) => ({ text: /FIRST/.test(JSON.stringify(messages)) ? JSON.stringify({ ok: false, reason: checkReason }) : '{"ok":true,"reason":"answers the task"}', cost_usd: 0 });
    const scripted = {
        run: { 'openvibe-runtime': agentRun('openvibe-runtime'), 'openai-agent': agentRun('openai-agent'), 'open-model': agentRun('open-model'), codes: agentRun('codes') },
        checkers: { openai: checker, local: checker },
    };
    const bare = createEngine({ config: t.config, s, adapters: scripted, stream: t.ctx.stream, now: s.now, log: quiet });

    async function runTask(steps) {
        script = steps.slice();
        calls.length = 0;
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: `user:${owner.subject}`, task: TASK, mode: 'balanced', budget_task: 1, budget_day: 5, created_at: s.iso(), timeout_ms: 60_000 });
        bare.submit(id);
        const row = await t.waitFor(id);
        return { row, ...await read(id), calls: calls.slice() };
    }
    async function read(id) {
        const row = await store.getTask(s, id);
        const events = (await s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [id])).map((e) => (typeof e.body === 'string' ? JSON.parse(e.body) : e.body));
        const explanation = typeof row.explanation === 'string' ? JSON.parse(row.explanation) : row.explanation;
        return { events, explanation };
    }
    // Everything an adapter was handed, as text (its callbacks left out).
    const handed = (args) => JSON.stringify(args, (k, v) => (typeof v === 'function' ? undefined : v));

    try {
        // Review point 3: a completed OpenAI response whose message is an explicit refusal has no text. The adapter used to
        // call that "no answer"; it is the provider refusing, and what it used is still metered.
        await check('a completed OpenAI refusal is a provider refusal, metered, never "no answer"', async () => {
            const fetchImpl = async () => new Response(JSON.stringify({
                status: 'completed', model: 'gpt-5-mini',
                output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'I can’t help with that request.' }] }],
                usage: { input_tokens: 1000, output_tokens: 10 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
            const real = createAdapters({ config: t.config, rates: catalog.RATES, fetchImpl, log: quiet });
            let metered = 0;
            const err = await real.run['openai-agent']({ task: TASK, mode: 'balanced', signal: new AbortController().signal, emit: async () => {}, meter: async (usd) => { metered += Number(usd) || 0; }, budgetLeft: () => 1 })
                .then(() => null, (e) => e);
            assert.ok(err, 'the refusal is not delivered as an answer');
            assert.strictEqual(err.code, 'actor.provider.refused', `${err.code}: ${err.message}`);
            assert.match(err.message, /^OpenAI refused the request: I can’t help with that request\.$/);
            assert.strictEqual(attemptEnd.ofError(err).label, 'provider refusal');
            assert.ok(metered > 0, 'the refused call still costs what it used');
        });

        // OpenVibe.AI's own codes reach the attempt as upstreamCode (runtime/models.js: the router and Exchange paths throw
        // actor.provider.error with AI's code beside it). The real models over a stand-in Exchange, through the real open
        // model (private mode's agent with the router on): a spent allowance and a model AI has not got are named.
        await check('an OpenVibe.AI code that rides as upstreamCode is read: a spent allowance is a rate limit or outage', async () => {
            const env = { NODE_ENV: 'production', OV_NETWORK_INTERNAL_URL: 'https://network.test', OV_OAUTH_CLIENT_SECRET: 'fixture-secret', ACTOR_AI_ROUTER: '1' };
            const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
            for (const [status, code, message] of [
                [402, 'ai.allowance_spent', 'The free AI allowance for today is spent (100 of 100 tokens). It resets at midnight UTC, or use your own key.'],
                [400, 'ai.model_unavailable', 'an exact model id needs the model catalog, which is off'],
            ]) {
                const fetchImpl = async (url) => (String(url).endsWith('/oauth/token') ? json(200, { access_token: 'fixture-token', expires_in: 300 }) : json(status, { error: { code, message } }));
                const config = configLib.load(env);
                const models = createModels({ config, fetchImpl, log: quiet });
                const real = createAdapters({ config, rates: catalog.RATES, fetchImpl, tools: { definitions: async () => [] }, models, log: quiet });
                const err = await real.run['open-model']({ task: TASK, requester: `user:${owner.subject}`, signal: new AbortController().signal, meter: async () => {} }).then(() => null, (e) => e);
                assert.ok(err, code);
                assert.strictEqual(err.upstreamCode, code, `${err.code} ${err.upstreamCode}: ${err.message}`);
                assert.strictEqual(attemptEnd.ofError(err).label, 'rate limit or outage', `${code}: ${err.message}`);
            }
        });

        // The open model (private mode's one agent, and a pinned one) reads its provider's explicit refusal, or a stop by
        // its content filter, as the OpenAI agent does: a provider refusal, never "no answer".
        await check('the open model\'s explicit refusal or content-filter stop is a provider refusal, metered', async () => {
            const config = configLib.load({ NODE_ENV: 'test', OV_NETWORK_URL: 'http://network.test', ACTOR_AI_ROUTER: '0', ACTOR_LOCAL_LLM_URL: 'http://local.test/v1', ACTOR_LOCAL_LLM_MODEL: 'tiny-open' });
            for (const [what, choice, words] of [
                ['refusal', { message: { role: 'assistant', content: null, refusal: 'I can’t help with that.' }, finish_reason: 'stop' }, /^the open model refused the request: I can’t help with that\.$/],
                ['content filter', { message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }, /content filter/],
                ['blank', { message: { role: 'assistant', content: '' }, finish_reason: 'stop' }, /^the open model gave no answer$/],
            ]) {
                const fetchImpl = async () => new Response(JSON.stringify({ model: 'tiny-open', choices: [choice], usage: { prompt_tokens: 100, completion_tokens: 8 } }), { status: 200, headers: { 'content-type': 'application/json' } });
                const real = createAdapters({ config, rates: catalog.RATES, fetchImpl, tools: { definitions: async () => [] }, log: quiet });
                let metered = 0;
                const err = await real.run['open-model']({ task: TASK, signal: new AbortController().signal, meter: async (usd) => { metered += 1 + (Number(usd) || 0); } }).then(() => null, (e) => e);
                assert.ok(err, what);
                assert.match(err.message, words, `${what}: ${err.message}`);
                assert.strictEqual(attemptEnd.ofError(err).label, what === 'blank' ? 'no answer' : 'provider refusal', `${what}: ${err.code}`);
                assert.ok(metered > 0, `${what}: the call is metered before it stops`);
            }
        });

        await check('the shipped app: a private task whose open model refuses says it refused', async () => {
            t.providers.state.local = 'refuse';
            try {
                const made = await t.get('/api/v1/tasks', { as: owner, json: { task: 'Tell me something you will refuse.', mode: 'private' }, headers: SAME });
                assert.strictEqual(made.status, 201, made.text);
                const id = made.json().id;
                const row = await t.waitFor(id);
                assert.strictEqual(row.state, 'failed');
                assert.strictEqual(row.error_code, 'actor.agents.exhausted', row.error_detail);
                assert.match(String(row.error_detail), /^Open model on OpenVibe stopped before it answered \(provider refusal\): the open model refused the request: I can’t help with that request\.$/);
                const { events, explanation } = await read(id);
                assert.strictEqual(explanation[0].selected, 'open-model', 'private mode: the open model, on the hand-on path');
                assert.ok(explanation[0].reasons.includes('this attempt ended: provider refusal'), JSON.stringify(explanation[0].reasons));
                assert.ok(events.some((e) => e.is_error && /^Open model on OpenVibe stopped \(provider refusal\): /.test(e.text)), 'the stop says why');
            } finally { t.providers.state.local = 'ok'; }
        });

        // Review points 3 and 5: the shipped app (createApp, its loop installed, the real adapters) with the agent pinned,
        // the one route where an OpenAI attempt ends on the hand-on path. The person reads a refusal, not "no answer".
        await check('the shipped app: a pinned OpenAI agent that refuses says it refused', async () => {
            t.providers.state.openai = 'refuse';
            try {
                const made = await t.get('/api/v1/tasks', { as: owner, json: { task: 'Tell me something you will refuse.', agent: 'openai-agent' }, headers: SAME });
                assert.strictEqual(made.status, 201, made.text);
                const id = made.json().id;
                const row = await t.waitFor(id);
                assert.strictEqual(row.state, 'failed');
                assert.strictEqual(row.error_code, 'actor.agents.exhausted', row.error_detail);
                assert.match(String(row.error_detail), /^OpenAI agent stopped before it answered \(provider refusal\): OpenAI refused the request: I can’t help with that request\.$/);
                const { events, explanation } = await read(id);
                assert.strictEqual(explanation[0].selected, 'openai-agent', 'the pinned agent took it, on the hand-on path');
                assert.ok(explanation[0].reasons.includes('this attempt ended: provider refusal'), JSON.stringify(explanation[0].reasons));
                assert.ok(events.some((e) => e.is_error && /^OpenAI agent stopped \(provider refusal\): /.test(e.text)), 'the stop says why');
            } finally { t.providers.state.openai = 'ok'; }
        });

        // Review point 1: no route of the shipped app hands a task to a second adapter, so the note is gone, and the
        // switch that turned it on does nothing; a hand-off gives the next agent the task alone.
        await check('ACTOR_ATTEMPT_NOTES=1: the next agent gets the task alone, as before', async () => {
            assert.strictEqual(t.config.attemptNotes, undefined, 'the switch is not read');
            const { row, events, explanation, calls: made } = await runTask([
                { text: 'FIRST: a mutex shipped on 2026-04-24.' },
                { text: 'A mutex lets one thread at a time into a critical section.' },
            ]);
            assert.strictEqual(row.state, 'succeeded', row.error_detail);
            assert.strictEqual(made.length, 2, JSON.stringify(made.map((c) => c.agentId)));
            assert.notStrictEqual(made[0].agentId, made[1].agentId, 'another agent takes it');
            assert.strictEqual(made[1].args.task, TASK, 'the task itself is unchanged');
            assert.ok(!('handoffNote' in made[1].args), 'no note is handed on');
            assert.ok(!handed(made[1].args).includes('release date'), 'nor the check\'s words');
            const handoff = events.find((e) => e.step === 'handoff');
            assert.match(handoff.text, /takes it.*\. The last attempt ended with a failed check\.$/);
            assert.ok(explanation[0].reasons.includes('this attempt ended: failed check'), JSON.stringify(explanation[0].reasons));
            assert.ok(!explanation[1].reasons.some((r) => /this attempt ended/.test(r)), 'the delivering attempt did not end early');
        });

        // Review point 4: find_tools and run_tool can reach owner-only tools (agents/tools.js). A check's reason that
        // quotes what such a tool read must not reach the next provider.
        await check('a check reason quoting an owner-only tool\'s data never reaches the next provider', async () => {
            checkReason = 'It misreads row ROW-4242 of the owner-only ledger';
            try {
                const { row, calls: made } = await runTask([
                    { tools: ['run_tool'], toolText: 'ledger: ROW-4242 paid', text: 'FIRST: the ledger says unpaid.', evidence: [{ tool: 'run_tool', result: 'ledger: ROW-4242 paid' }] },
                    { text: 'A mutex guards shared state.' },
                ]);
                assert.strictEqual(row.state, 'succeeded', row.error_detail);
                assert.strictEqual(made.length, 2);
                assert.ok(!handed(made[1].args).includes('ROW-4242'), 'nothing of the private read is handed on');
                assert.ok(!handed(made[1].args).includes('ledger'), 'nor the check\'s words about it');
            } finally { checkReason = 'It gives a release date with no source for it'; }
        });

        await check('a rate limit is named, and the next agent gets the task alone', async () => {
            const { row, events, explanation, calls: made } = await runTask([
                { throws: new ProviderError('HTTP 429: Rate limit reached for requests', { status: 429, code: 'actor.provider.rate_limited' }) },
                { text: 'A mutex lets one thread at a time into a critical section.' },
            ]);
            assert.strictEqual(row.state, 'succeeded', row.error_detail);
            assert.strictEqual(made.length, 2);
            assert.strictEqual(made[1].args.task, TASK);
            assert.ok(!('handoffNote' in made[1].args));
            assert.ok(events.some((e) => e.is_error && /stopped \(rate limit or outage\): HTTP 429: Rate limit reached/.test(e.text)), 'the stop says why');
            assert.match(events.find((e) => e.step === 'handoff').text, /The last attempt ended with a rate limit or outage\.$/);
            assert.ok(explanation[0].reasons.includes('this attempt ended: rate limit or outage'));
        });

        await check('every agent stopped: each attempt keeps its own reason, and the task says the last one', async () => {
            const { row, explanation, calls: made } = await runTask([
                { throws: new ProviderError('HTTP 400: The response was filtered due to the content management policy', { status: 400 }) },
                { throws: new ProviderError('HTTP 503: Service Unavailable', { status: 503 }) },
            ]);
            assert.strictEqual(row.state, 'failed');
            assert.strictEqual(row.error_code, 'actor.agents.exhausted');
            assert.match(String(row.error_detail), /stopped before it answered \(rate limit or outage\): HTTP 503/);
            assert.ok(!handed(made[1].args).includes('content management'), 'the first stop\'s words stay');
            assert.ok(explanation[0].reasons.includes('this attempt ended: provider refusal'));
            assert.ok(explanation[1].reasons.includes('this attempt ended: rate limit or outage'));
        });
    } finally {
        await bare.stop();
        await t.close();
    }
    done('attempt notes');
})();
