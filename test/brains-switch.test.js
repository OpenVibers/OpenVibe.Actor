'use strict';
/**
 * Brains (backlog item 70): switch models in a tap, end to end. actor-day proved one tap ('openvibe') on a
 * parked run and model-prefs proved own-key routing in isolation; nothing proved every choice through the
 * tap. Here one parked run is tapped through every choice the picker offers — auto, openvibe, each own:<provider>,
 * the own:node alias and catalogue ids — asserting acceptance, the recorded override and what modelChoice()
 * hands the next step; the refusals (unknown provider/model, a no-tools model, an uncensored model without
 * adult opt-in) leave the override untouched. The final tap is own:deepseek: the resumed step runs under that
 * choice, and since the run is capped and OpenVibe.AI prices an own-key call only after it (its fee is stated nowhere
 * here), no loop turn is sent on it and the run fails saying so (review of Actor #859 at 1ac6b436: a capped run
 * sends a call only on a stated price). The person's computer (link) is stated free and runs end to end; whatever does reach AI carries the
 * person's own credential name and no key material, and the run meters exactly what AI billed.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}
(async () => {
    // The OpenVibe.AI stand-in answers as AI does (OpenVibe.AI server/credentials.js, console/presets.js): a person's
    // own key only under AI's own credential names (gemini for Google, link for their computer), and 404
    // credential.not_found for any other name, node included. A Link run costs nothing; a key run carries AI's fee;
    // a router run (ai.complete on /api/v1/runs) its price. `billed` is what AI charged for each call.
    const AI_CREDENTIALS = ['anthropic', 'openai', 'gemini', 'deepseek', 'mistral', 'xai', 'groq', 'cerebras', 'together', 'fireworks', 'openrouter', 'minimax', 'tencent', 'custom', 'link'];
    const KEY_FEE = 0.01;
    const ROUTER_PRICE = 0.003;
    const aiCalls = [];
    const aiStub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let json = null;
            try { json = JSON.parse(body); } catch { /* recorded below as null */ }
            const call = { path: req.url, credential: req.headers['x-openvibe-credential'] || null, body: json, billed: 0 };
            aiCalls.push(call);
            const answer = { role: 'assistant', content: 'All done.' };
            if (req.method === 'POST' && req.url.startsWith('/api/v1/runs')) {
                call.billed = ROUTER_PRICE;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ run: { id: 'run_stub_' + aiCalls.length, workflow: 'ai.complete', status: 'succeeded',
                    output: { choices: [{ message: answer, finish_reason: 'stop' }], model: json && json.input && json.input.model !== 'openvibe' ? json.input.model : 'deepseek-chat' },
                    usage: { tokens_in: 500, tokens_out: 10, cost_usd: ROUTER_PRICE } } }));
                return;
            }
            const provider = String(call.credential || '').split(':')[0];
            if (!AI_CREDENTIALS.includes(provider)) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'credential.not_found', message: 'no credential stored for that provider' } }));
                return;
            }
            call.billed = provider === 'link' ? 0 : KEY_FEE;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                model: 'deepseek-chat',
                choices: [{ message: answer, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5000, completion_tokens: 100 },
                x_openvibe: { cost_usd: call.billed, provider, resolved_model: 'deepseek-chat' },
            }));
        });
    });
    await new Promise((r) => aiStub.listen(0, '127.0.0.1', r));
    const aiUrl = `http://127.0.0.1:${aiStub.address().port}`;
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '1', OV_AI_URL: aiUrl, ACTOR_AI_TIMEOUT_MS: '8000' },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const owner = 'user:' + bea.subject;
        await api(bea);
        await api(bea, '/goals', { text: 'Research a useful topic', lane: 'brief_me' });
        await api(bea, '/resume', {});
        t.config.loop.selfReflections = 0;
        t.providers.reset(); t.providers.state.smart = 'tool';
        const askScript = () => ({ content: 'I need your preferred city.', tool_calls: [{ id: 'ask_1', type: 'function', function: {
            name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?', options: ['Paris', 'Berlin'] }),
        } }] });
        t.providers.state.script = [askScript()];
        const choicesSeen = [];
        const realWithChoice = t.ctx.models.withChoice;
        t.ctx.models.withChoice = (choice, fn) => { choicesSeen.push(choice); return realWithChoice(choice, fn); };
        t.ctx.models.aiCatalog = async () => [
            { id: 'good-model@r1', availability: 'available', tool_calls: true },
            { id: 'notools@r1', availability: 'available', tool_calls: false },
            { id: 'uncensored-max@r1', availability: 'available', tool_calls: true },
        ];
        const [id] = await t.ctx.day.tick();
        assert.ok(id, 'a due goal starts a task');
        const ask = await until(async () => (await t.ctx.day.asks(owner))[0]);
        const db = t.ctx.s.db;
        const override = async () => (await db.maybe('SELECT model_override FROM actor_day_runs WHERE task_id=$1', [id])).model_override;
        const tap = (model, as = bea) => api(as, `/runs/${id}/model`, { model });

        // Every choice the picker offers is accepted mid-run and recorded as the override.
        const offered = ['auto', 'openvibe', 'own:openai', 'own:anthropic', 'own:deepseek', 'own:google', 'own:openrouter', 'own:mistral', 'own:link', 'good-model@r1'];
        for (const choice of offered) {
            const res = await tap(choice);
            assert.equal(res.status, 200, `${choice}: ${res.text}`);
            assert.equal(res.json().model, choice, `${choice} is recorded under its own name`);
            assert.equal(res.json().effective, 'next_step', `${choice} takes effect at the next step`);
            assert.equal(await override(), choice, `${choice} is the run override`);
        }
        const alias = await tap('own:node');
        assert.equal(alias.status, 200, alias.text);
        assert.equal(alias.json().model, 'own:link', 'the own:node alias lands on own:link');
        assert.equal(await override(), 'own:link');

        // What the next step is handed follows the last tap.
        await tap('own:deepseek');
        assert.deepEqual(await t.ctx.day.modelChoice(id), { subject: bea.subject, provider: 'deepseek', model: null }, 'own:deepseek hands the step the person and provider, no model pin');
        await tap('good-model@r1');
        assert.deepEqual(await t.ctx.day.modelChoice(id), { subject: bea.subject, model: 'good-model@r1' }, 'a catalogue id hands the step that model');
        await tap('openvibe');
        assert.deepEqual(await t.ctx.day.modelChoice(id), { subject: bea.subject, model: null }, 'openvibe hands the step the gateway default');

        // Refusals change nothing.
        for (const [bad, pattern] of [
            ['own:unknown', /available model from your account/],
            ['no-such-model@r1', /available model from your account/],
            ['notools@r1', /cannot use the tools/],
            ['uncensored-max@r1', /available model from your account/],
            ['', /Choose an available model/],
        ]) {
            const res = await tap(bad);
            assert.equal(res.status, 422, `${bad || '(empty)'} refused: ${res.text}`);
            assert.match(res.json().detail || res.text, pattern, `${bad || '(empty)'} refused for the stated reason`);
            assert.equal(await override(), 'openvibe', 'a refused tap leaves the override where it was');
        }
        const stolen = await tap('own:deepseek', other);
        assert.notEqual(stolen.status, 200, 'another person cannot tap on this run');
        assert.equal(await override(), 'openvibe', 'the stranger tap changed nothing');

        const waitReady = async (askId) => {
            const row = await t.ctx.s.db.maybe('SELECT wait_id FROM actor_day_asks WHERE id=$1', [askId]);
            await until(async () => (await t.ctx.waits.get(row.wait_id)).remaining_ms != null);
        };

        // A call that carries the loop's tools is a loop turn (the engine's own check calls carry none).
        const loopTurn = (c) => Boolean(c.body && ((Array.isArray(c.body.tools) && c.body.tools.length)
            || (c.body.input && Array.isArray(c.body.input.tools) && c.body.input.tools.length)));

        // The end-to-end tap: own:deepseek. The resumed step runs under that choice, but the run is capped and AI prices
        // an own-key call only after it: no loop turn is sent on a price stated nowhere.
        assert.equal((await tap('own:deepseek')).status, 200);
        await waitReady(ask.id);
        const answered = await api(bea, '/asks/' + ask.id + '/answer', { text: 'Berlin' });
        assert.equal(answered.status, 200, answered.text);
        const end = await t.waitFor(id);
        // Nothing to deliver yet, so the run fails and says why: the price, not the money.
        assert.deepEqual([end.state, end.error_code], ['failed', 'actor.budget.exceeded'], end.error_detail);
        assert.match(end.error_detail, /no known price/);
        assert.ok(choicesSeen.some((c) => c && c.provider === 'deepseek' && c.subject === bea.subject), 'the resumed step ran inside withChoice(own:deepseek)');
        const mine = aiCalls.filter((c) => c.path.endsWith('/v1/chat/completions'));
        assert.ok(!mine.some(loopTurn), 'no loop turn went out on an own key whose price is stated nowhere');
        for (const call of mine) {
            assert.equal(call.credential, 'deepseek:' + bea.subject, 'AI is handed the provider and the bare subject, never a key');
            assert.equal(call.body.prefer.provider, 'deepseek', 'the provider preference is the tapped one');
            assert.equal(call.body.on_behalf_of.id, bea.subject, 'the call names the person it runs for');
        }
        assert.ok(!JSON.stringify(aiCalls).includes('sk-'), 'no key material anywhere in the own-key calls');

        // Every choice runs end to end on what it is: a Link step (stated free) really reaches OpenVibe.AI under AI's own
        // provider name (link for both Link aliases); a step on a person's key or AI's router, priced by AI only after
        // the call, sends no loop turn in a capped run (unpriced). Either way the run meters exactly what AI billed, a
        // Link step nothing. Auto follows the saved pick (gemini for Google), or without one takes AI's router like
        // OpenVibe and a catalogue id (ACTOR_AI_ROUTER on, as in production), with no own-key credential.
        const taskCost = async (taskId) => Number((await t.ctx.s.db.maybe('SELECT cost_usd FROM tasks WHERE id=$1', [taskId])).cost_usd) || 0;
        const cycle = async (choice, { dispatched = null, savedPick = null, router = false, expectModel = null, brain = null, unpriced = false } = {}) => {
            const label = choice || 'brain ' + brain;
            if (savedPick) assert.equal((await t.get('/api/v1/me/model', { as: bea, method: 'PUT', json: { choice: 'auto' }, headers: SAME })).status, 200, 'saved pick cleared to auto before the run starts');
            // Each choice starts on a fresh day: the goal's daily budget (brief_me, $0.25) would otherwise run out
            // over a dozen billed cycles and leave the last runs without tools.
            await t.ctx.s.db.query('DELETE FROM actor_day_usage WHERE actor_id=(SELECT id FROM actors WHERE owner=$1)', [owner]);
            t.providers.reset(); t.providers.state.smart = 'tool';
            t.providers.state.script = [askScript()];
            await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(Date.now() - 60000).toISOString()]);
            await t.ctx.s.db.query('UPDATE actor_day_goals SET next_due_at=$2 WHERE owner=$1 AND deleted_at IS NULL', [owner, new Date(Date.now() - 60000).toISOString()]);
            await api(bea, '/resume', {});
            const [runId] = await t.ctx.day.tick();
            assert.ok(runId, `${label} cycle starts`);
            const park = await until(async () => (await t.ctx.day.asks(owner)).find((x) => x.kind === 'answer_question'));
            await waitReady(park.id);
            // The saved pick or brain lands after parking: before the park the run must still start on the corridor stand-in.
            if (savedPick && savedPick !== 'auto') assert.equal((await t.get('/api/v1/me/model', { as: bea, method: 'PUT', json: { choice: savedPick }, headers: SAME })).status, 200, 'saved pick stored');
            if (brain) assert.equal((await api(bea, '', { brain }, 'PATCH')).status, 200, `${brain} saved as the Actor's brain`);
            if (brain === 'own:node') assert.deepEqual(await t.ctx.day.modelChoice(runId), { subject: bea.subject, provider: 'link', model: null }, 'a saved own:node brain hands the step link');
            const before = aiCalls.length;
            const corridorBefore = t.providers.requests.length;
            const costBefore = await taskCost(runId);
            t.config.ai.router = router;
            let doneRun;
            try {
                if (choice) assert.equal((await api(bea, `/runs/${runId}/model`, { model: choice })).status, 200, `${label} tap accepted`);
                assert.equal((await api(bea, '/asks/' + park.id + '/answer', { text: 'Berlin' })).status, 200, `${label} answer accepted`);
                doneRun = await t.waitFor(runId);
            } finally { t.config.ai.router = false; }
            if (unpriced) {
                assert.deepEqual([doneRun.state, doneRun.error_code], ['failed', 'actor.budget.exceeded'], `${label}: ${doneRun.error_detail}`);
                assert.match(doneRun.error_detail, /no known price/, `${label} says the price is unknown`);
            } else assert.equal(doneRun.state, 'succeeded', `${label}: ${doneRun.error_code} ${doneRun.error_detail}`);
            const fresh = aiCalls.slice(before);
            const ownKey = fresh.filter((c) => c.path.endsWith('/v1/chat/completions'));
            const routed = fresh.filter((c) => c.path.startsWith('/api/v1/runs'));
            if (unpriced) {
                // Capped, and no price stated for the route: no loop turn goes out, on a key or on the router.
                assert.ok(!fresh.some(loopTurn), `${label} sent no loop turn on a route with no stated price`);
                if (dispatched) assert.ok(ownKey.every((c) => c.credential === dispatched + ':' + bea.subject), `${label} anything sent names ${dispatched}`);
                else assert.equal(ownKey.length, 0, `${label} made no own-key AI call`);
            } else if (dispatched) {
                assert.ok(ownKey.length >= 1, `${label} reached AI on the person's own credential`);
                assert.deepEqual([...new Set(ownKey.map((c) => c.credential))], [dispatched + ':' + bea.subject], `${label} dispatched as ${dispatched}`);
                assert.deepEqual([...new Set(ownKey.map((c) => c.body.prefer.provider))], [dispatched], `${label} preference dispatched as ${dispatched}`);
                assert.equal(routed.length, 0, `${label} never rode the router`);
            } else {
                assert.equal(ownKey.length, 0, `${label} made no own-key AI call`);
                assert.ok(routed.length >= 1, `${label} rode AI's router`);
                assert.ok(routed.every((c) => c.body.workflow === 'ai.complete' && c.body.on_behalf_of.id === bea.subject && !c.credential), `${label} router run names the person, no credential`);
                // No pin: each call names its tier's policy on AI's router. A catalogue id pins that model on every call.
                const policies = Object.values(t.config.ai.models);
                if (expectModel) assert.ok(routed.every((c) => c.body.input.model === expectModel), `${label} router model is ${expectModel}`);
                else assert.ok(routed.every((c) => policies.includes(c.body.input.model)), `${label} router models are tier policies: ${routed.map((c) => c.body.input.model)}`);
            }
            assert.equal(t.providers.requests.length, corridorBefore, `${label} resumed step never reached the corridor`);
            const billed = fresh.reduce((sum, c) => sum + c.billed, 0);
            const metered = (await taskCost(runId)) - costBefore;
            assert.ok(Math.abs(metered - billed) < 1e-9, `${label} metered ${metered}, AI billed ${billed}`);
            if (dispatched === 'link') assert.equal(billed, 0, `${label} costs nothing`);
            else if (!unpriced) assert.ok(billed > 0, `${label} carries its fee`);
            if (brain) assert.equal((await api(bea, '', { brain: 'auto' }, 'PATCH')).status, 200, 'brain back to auto');
        };
        for (const [p, dispatched] of [['openai', 'openai'], ['anthropic', 'anthropic'], ['deepseek', 'deepseek'], ['google', 'gemini'], ['openrouter', 'openrouter'], ['mistral', 'mistral']]) {
            await cycle('own:' + p, { dispatched, unpriced: true });
        }
        await cycle('own:link', { dispatched: 'link' });
        await cycle('own:node', { dispatched: 'link' });
        await cycle('auto', { dispatched: 'gemini', savedPick: 'own:google', unpriced: true });
        await cycle('auto', { dispatched: 'link', savedPick: 'own:link' });
        await cycle('auto', { savedPick: 'auto', router: true, unpriced: true });
        await cycle('openvibe', { router: true, unpriced: true });
        await cycle('good-model@r1', { router: true, expectModel: 'good-model@r1', unpriced: true });
        // The picker's Link button saves own:node as the Actor's brain: with no tap, the step still runs as link.
        await cycle(null, { dispatched: 'link', brain: 'own:node' });

        // The seam itself: models.chat under every own-key choice against an AI that refuses names it does not know.
        const { createModels } = require('../server/runtime/models');
        const PERSON = 'usr_01JZ0000000000000000000AAA';
        const unitCalls = [];
        const unitReply = (status, obj) => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': 'application/json', 'x-request-id': 'req_unit' }), json: async () => obj, text: async () => JSON.stringify(obj) });
        const unit = createModels({
            config: {
                models: { tiers: {}, providerOrder: ['openai'], listTimeoutMs: 200 },
                providers: { openai: { apiKey: 'op-key', baseUrl: 'https://api.openai.test/v1', model: 'gpt-5-mini' } },
                ai: { url: 'https://ai.openvibe.services', audience: 'openvibe.ai', scope: 'ai.run.create', clientId: 'actor', clientSecret: 'actor-secret', timeoutMs: 5000, router: true },
                networkInternalUrl: 'https://network.test', networkUrl: 'https://openvibe.network',
                oauth: { clientId: 'actor', clientSecret: 'actor-secret' },
            },
            fetchImpl: async (url, opts = {}) => {
                const u = String(url);
                if (u.includes('/oauth/token')) return unitReply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 300, scope: 'ai.run.create' });
                const call = { url: u, headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null };
                unitCalls.push(call);
                if (u.includes('ai.openvibe.services') && call.body && call.body.workflow === 'ai.complete')
                    return unitReply(200, { run: { id: 'run_1', status: 'succeeded', output: { choices: [{ message: { role: 'assistant', content: 'router answer' }, finish_reason: 'stop' }], model: 'gpt-5-mini' }, usage: { tokens_in: 5, tokens_out: 5, cost_usd: ROUTER_PRICE } } });
                if (u.includes('ai.openvibe.services')) {
                    const provider = String(call.headers['x-openvibe-credential'] || '').split(':')[0];
                    if (!AI_CREDENTIALS.includes(provider)) return unitReply(404, { error: { code: 'credential.not_found', message: 'no credential stored for that provider' } });
                    return unitReply(200, { choices: [{ message: { role: 'assistant', content: 'ai answer' }, finish_reason: 'stop' }], model: 'x', usage: { prompt_tokens: 5, completion_tokens: 5 }, x_openvibe: { cost_usd: provider === 'link' ? 0 : KEY_FEE, provider } });
                }
                return unitReply(200, { choices: [{ message: { role: 'assistant', content: 'corridor answer' }, finish_reason: 'stop' }], model: 'gpt-5.1', usage: { prompt_tokens: 10, completion_tokens: 5 } });
            },
            log: { log() {}, warn() {}, error() {} },
        });
        for (const [provider, dispatched, fee] of [['openai', 'openai', KEY_FEE], ['anthropic', 'anthropic', KEY_FEE], ['deepseek', 'deepseek', KEY_FEE], ['mistral', 'mistral', KEY_FEE], ['openrouter', 'openrouter', KEY_FEE], ['google', 'gemini', KEY_FEE], ['link', 'link', 0], ['node', 'link', 0]]) {
            unitCalls.length = 0;
            const r = await unit.withChoice({ subject: PERSON, provider }, () => unit.chat({ messages: [{ role: 'user', content: 'hi' }] }));
            const ai = unitCalls.filter((c) => c.url.includes('ai.openvibe.services'));
            assert.equal(ai.length, 1, `${provider} dispatched to AI once`);
            assert.equal(ai[0].headers['x-openvibe-credential'], `${dispatched}:${PERSON}`, `${provider} credential dispatched as ${dispatched}`);
            assert.equal(ai[0].body.prefer.provider, dispatched, `${provider} preference dispatched as ${dispatched}`);
            assert.equal(r.text, 'ai answer', `${provider} answered by the person's own credential`);
            assert.equal(r.cost_usd, fee, `${provider} metered at ${fee}`);
        }
        for (const [choice, expectModel] of [[{ subject: PERSON }, 'openvibe'], [{ subject: PERSON, model: 'gpt-5-mini' }, 'gpt-5-mini']]) {
            unitCalls.length = 0;
            const r = await unit.withChoice(choice, () => unit.chat({ messages: [{ role: 'user', content: 'hi' }] }));
            const routed = unitCalls.filter((c) => c.body && c.body.workflow === 'ai.complete');
            assert.equal(routed.length, 1, 'a choice without an own key rides the AI router, no credential');
            assert.equal(routed[0].body.input.model, expectModel, `router model is ${expectModel}`);
            assert.ok(!('x-openvibe-credential' in routed[0].headers), 'no own-key credential on the router call');
            assert.equal(r.cost_usd, ROUTER_PRICE, 'router metering lands');
            assert.ok(r.text, 'the router answer comes back');
        }

        console.log('brains switch: every choice taps, refuses and runs end to end');
    } finally { await t.close(); aiStub.close(); }
    done();
})().catch((err) => { process.stdout.write(`BRAINS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
