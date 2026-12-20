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
        t.providers.state.script = [{ content: 'I need your preferred city.', tool_calls: [{ id: 'ask_1', type: 'function', function: {
            name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?', options: ['Paris', 'Berlin'] }),
        } }] }];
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

        // The end-to-end tap: own:deepseek, then the resumed step really runs on the person's own key.
        assert.equal((await tap('own:deepseek')).status, 200);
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

        console.log('brains switch: every choice taps, refuses and runs end to end');
    } finally { await t.close(); aiStub.close(); }
    done();
})().catch((err) => { process.stdout.write(`BRAINS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
