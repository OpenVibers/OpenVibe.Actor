'use strict';
/**
 * Brains (backlog item 70): switch models in a tap, end to end. actor-day proved one tap ('openvibe') on a
 * parked run and model-prefs proved own-key routing in isolation; nothing proved every choice through the
 * tap. Here one parked run is tapped through every choice the picker offers — auto, openvibe, each own:<provider>,
 * the own:node alias and catalogue ids — asserting acceptance, the recorded override and what modelChoice()
 * hands the next step; the refusals (unknown provider/model, a no-tools model, an uncensored model without
 * adult opt-in) leave the override untouched. The final tap is own:deepseek: the resumed step must reach the
 * OpenVibe.AI stand-in on the person's own-key credential (the bare subject, no key material), with the loop's
 * tools, and its AI-priced fee must land in the run's measured cost.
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
    const aiCalls = [];
    const aiStub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let json = null;
            try { json = JSON.parse(body); } catch { /* recorded below as null */ }
            aiCalls.push({ path: req.url, credential: req.headers['x-openvibe-credential'] || null, body: json });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                model: 'deepseek-chat',
                choices: [{ message: { role: 'assistant', content: 'All done.' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5000, completion_tokens: 100 },
                x_openvibe: { cost_usd: 0.01, provider: 'deepseek', resolved_model: 'deepseek-chat' },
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

        // The end-to-end tap: own:deepseek, then the resumed step really runs on the person's own key.
        assert.equal((await tap('own:deepseek')).status, 200);
        await waitReady(ask.id);
        const answered = await api(bea, '/asks/' + ask.id + '/answer', { text: 'Berlin' });
        assert.equal(answered.status, 200, answered.text);
        const end = await t.waitFor(id);
        assert.equal(end.state, 'succeeded', end.error_detail);
        assert.ok(choicesSeen.some((c) => c && c.provider === 'deepseek' && c.subject === bea.subject), 'the resumed step ran inside withChoice(own:deepseek)');
        const mine = aiCalls.filter((c) => c.path.endsWith('/v1/chat/completions'));
        assert.ok(mine.length >= 1, 'the own-key step reached the OpenVibe.AI stand-in');
        const call = mine.find((c) => c.credential === 'deepseek:' + bea.subject) || mine[mine.length - 1];
        assert.equal(call.credential, 'deepseek:' + bea.subject, 'AI is handed the provider and the bare subject, never a key');
        assert.equal(call.body.prefer.provider, 'deepseek', 'the provider preference is the tapped one');
        assert.equal(call.body.on_behalf_of.id, bea.subject, 'the call names the person it runs for');
        assert.ok(mine.some((c) => c.credential === 'deepseek:' + bea.subject && Array.isArray(c.body.tools) && c.body.tools.length), 'the loop tools travel with an own-key call');
        assert.ok(!JSON.stringify(aiCalls).includes('sk-'), 'no key material anywhere in the own-key calls');
        assert.ok(Number(end.cost_usd) >= 0.01, 'the AI-priced fee of the own-key step lands in the measured cost');

        // Every mapped dispatch runs end to end under AI's provider name, metered; Auto follows the
        // saved pick; OpenVibe and catalogue choices make no own-key AI call at all.
        const cycle = async (choice, dispatched, { savedPick = null, expectModel = null } = {}) => {
            if (savedPick === 'auto') assert.equal((await t.get('/api/v1/me/model', { as: bea, method: 'PUT', json: { choice: 'auto' }, headers: SAME })).status, 200, 'saved pick cleared to auto');
            t.providers.reset(); t.providers.state.smart = 'tool';
            t.providers.state.script = [askScript()];
            await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(Date.now() - 60000).toISOString()]);
            await t.ctx.s.db.query('UPDATE actor_day_goals SET next_due_at=$2 WHERE owner=$1 AND deleted_at IS NULL', [owner, new Date(Date.now() - 60000).toISOString()]);
            await api(bea, '/resume', {});
            const [runId] = await t.ctx.day.tick();
            assert.ok(runId, `${choice} cycle starts`);
            const park = await until(async () => (await t.ctx.day.asks(owner)).find((x) => x.kind === 'answer_question'));
            await waitReady(park.id);
            // The saved pick lands after parking: before the park the run must still start on the corridor stand-in.
            if (savedPick && savedPick !== 'auto') assert.equal((await t.get('/api/v1/me/model', { as: bea, method: 'PUT', json: { choice: savedPick }, headers: SAME })).status, 200, 'saved pick stored');
            const before = aiCalls.length;
            assert.equal((await api(bea, `/runs/${runId}/model`, { model: choice })).status, 200, `${choice} tap accepted`);
            assert.equal((await api(bea, '/asks/' + park.id + '/answer', { text: 'Berlin' })).status, 200, `${choice} answer accepted`);
            const doneRun = await t.waitFor(runId);
            assert.equal(doneRun.state, 'succeeded', doneRun.error_detail);
            const fresh = aiCalls.slice(before).filter((c) => c.path.endsWith('/v1/chat/completions'));
            if (dispatched) {
                assert.ok(fresh.some((c) => c.credential === dispatched + ':' + bea.subject), `${choice} dispatched as ${dispatched}`);
                assert.ok(fresh.some((c) => c.body.prefer.provider === dispatched), `${choice} preference dispatched as ${dispatched}`);
                assert.ok(Number(doneRun.cost_usd) >= 0.01, `${choice} fee metered`);
            } else {
                assert.equal(fresh.length, 0, `${choice} made no own-key AI call`);
            }
            if (expectModel) {
                const req = t.providers.requests.at(-1);
                assert.equal(req.body.model, expectModel, `${choice} corridor call carries the tapped model`);
            }
        };
        await cycle('own:google', 'gemini');
        await cycle('own:node', 'node');
        await cycle('own:link', 'node');
        await cycle('auto', 'gemini', { savedPick: 'own:google' });
        // OpenVibe and catalogue choices dispatch on the router/corridor path, covered at the seam below.

        // Dispatch matrix at the seam itself: every choice through models.chat against a capturing
        // fetch — dispatched provider name and metered cost for own keys, no AI call without one.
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
                    return unitReply(200, { run: { id: 'run_1', status: 'succeeded', output: { choices: [{ message: { role: 'assistant', content: 'router answer' }, finish_reason: 'stop' }], model: 'gpt-5-mini' }, usage: { tokens_in: 5, tokens_out: 5, cost_usd: 0.01 } } });
                if (u.includes('ai.openvibe.services')) return unitReply(200, { choices: [{ message: { role: 'assistant', content: 'ai answer' }, finish_reason: 'stop' }], model: 'x', usage: { prompt_tokens: 5, completion_tokens: 5 }, x_openvibe: { cost_usd: 0.01, provider: 'mapped' } });
                return unitReply(200, { choices: [{ message: { role: 'assistant', content: 'corridor answer' }, finish_reason: 'stop' }], model: 'gpt-5.1', usage: { prompt_tokens: 10, completion_tokens: 5 } });
            },
            log: { log() {}, warn() {}, error() {} },
        });
        for (const [provider, dispatched] of [['openai', 'openai'], ['anthropic', 'anthropic'], ['deepseek', 'deepseek'], ['mistral', 'mistral'], ['openrouter', 'openrouter'], ['google', 'gemini'], ['link', 'node'], ['node', 'node']]) {
            unitCalls.length = 0;
            const r = await unit.withChoice({ subject: PERSON, provider }, () => unit.chat({ messages: [{ role: 'user', content: 'hi' }] }));
            const ai = unitCalls.filter((c) => c.url.includes('ai.openvibe.services'));
            assert.equal(ai.length, 1, `${provider} dispatched to AI once`);
            assert.equal(ai[0].headers['x-openvibe-credential'], `${dispatched}:${PERSON}`, `${provider} credential dispatched as ${dispatched}`);
            assert.equal(ai[0].body.prefer.provider, dispatched, `${provider} preference dispatched as ${dispatched}`);
            assert.equal(r.cost_usd, 0.01, `${provider} metering lands`);
        }
        for (const [choice, expectModel] of [[{ subject: PERSON }, 'openvibe'], [{ subject: PERSON, model: 'gpt-5-mini' }, 'gpt-5-mini']]) {
            unitCalls.length = 0;
            const r = await unit.withChoice(choice, () => unit.chat({ messages: [{ role: 'user', content: 'hi' }] }));
            const routed = unitCalls.filter((c) => c.body && c.body.workflow === 'ai.complete');
            assert.equal(routed.length, 1, 'a choice without an own key rides the AI router, no credential');
            assert.equal(routed[0].body.input.model, expectModel, `router model is ${expectModel}`);
            assert.ok(!('x-openvibe-credential' in routed[0].headers), 'no own-key credential on the router call');
            assert.equal(r.cost_usd, 0.01, 'router metering lands');
            assert.ok(r.text, 'the router answer comes back');
        }

        console.log('brains switch: every choice taps, refuses and runs end to end');
    } finally { await t.close(); aiStub.close(); }
    done();
})().catch((err) => { process.stdout.write(`BRAINS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
