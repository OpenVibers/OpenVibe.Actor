'use strict';
// Plan 258: an answer's reliability ("4 claims, 4 grounded", "2 sure · 1 likely", "N claims checked") is shown only when
// a passed check had tool results in the evidence log to read the claims against. Without evidence the page says who
// checked it and no more; an answer no checker read gets no tick and says it was not checked.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { reliabilityOf } = require('../server/tasks/reliability');
const { createLedger } = require('../server/runtime/evidence');
const confidence = require('../server/runtime/brain/confidence');

const SAME = { 'sec-fetch-site': 'same-origin' };
const CHECKED = { by: 'deepseek:deepseek-flash', cross_family: true, reason: 'ok', claims: 3, grounded: 3, confidence: { sure: 1, likely: 1, unverified: 1, unsure: 0 } };
const EVIDENCE = [{ id: 'E1', tool: 'read_page', input: { url: 'https://a.example/pricing' }, text: 'A · €4.51/month', sources: [] }];

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;

    t.providers.state.script = [{ content: 'A is cheapest.' }];
    const created = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Which offer is cheapest?' }, headers: SAME })).json();
    await t.waitFor(created.id);
    const row = await s.db.maybe('SELECT * FROM tasks WHERE id = $1', [created.id]);
    const base = typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
    const setResult = (patch) => s.db.query('UPDATE tasks SET result = $2::jsonb WHERE id = $1', [created.id, JSON.stringify({ ...base, answer: 'A is cheapest.', ...patch })]);
    const checkLine = (text) => {
        const m = text.match(/<p class="checked-line[^"]*" id="check-step">[\s\S]*?<\/p>/);
        return m ? m[0] : '';
    };

    try {
        await check('reliability needs a passed check and a tool result with something in it', async () => {
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: EVIDENCE }).show, true);
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: [] }).show, false, 'no evidence');
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: [{ id: 'E1', tool: 'x', text: '  ' }] }).show, false, 'an empty tool result');
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: [{ id: 'note', text: 'made up' }] }).show, false, 'not a ledger id');
            assert.strictEqual(reliabilityOf({ checked: false, evidence: EVIDENCE }).show, false, 'not checked');
            assert.strictEqual(reliabilityOf({ checked: { claims: 3 }, evidence: EVIDENCE }).checked, false, 'no checker named');
            assert.strictEqual(reliabilityOf(null).show, false);
        });

        await check('with evidence and a passed check: the claims, grounding and confidence are shown', async () => {
            await setResult({ checked: CHECKED, evidence: EVIDENCE });
            const line = checkLine((await t.get(`/tasks/${created.id}`, { as: kim })).text);
            assert.ok(line.includes('Checked: 3 claims, 3 grounded · 1 sure · 1 likely · 1 unverified · by DeepSeek Flash, another model family'), line);
            assert.ok(line.includes('<svg'), 'the tick');
            const turn = await t.get(`/chat/turn/${created.id}`, { as: kim });
            assert.ok(turn.text.includes('3 claims checked'), 'the chat says it in words');
        });

        await check('a passed check with no tool results: who checked it, and no reliability label', async () => {
            await setResult({ checked: CHECKED, evidence: [] });
            const page = (await t.get(`/tasks/${created.id}`, { as: kim })).text;
            const line = checkLine(page);
            assert.ok(line.includes('Checked by DeepSeek Flash, another model family · no tool results, so no reliability shown'), line);
            assert.ok(!/grounded|sure|likely|unverified/.test(line), 'no counts without evidence');
            const turn = await t.get(`/chat/turn/${created.id}`, { as: kim });
            assert.strictEqual(turn.status, 200);
            assert.ok(!turn.text.includes('claims checked'), 'the chat does not count claims either');
        });

        await check('an answer no checker read: no tick, and it says so', async () => {
            await setResult({ checked: false, evidence: EVIDENCE });
            const line = checkLine((await t.get(`/tasks/${created.id}`, { as: kim })).text);
            assert.ok(line.includes('class="checked-line is-unchecked"') && line.includes('Not checked: shown as it was written.'), line);
            assert.ok(!line.includes('<svg') && !line.includes('Checked'), 'never a green "Checked" for an unchecked answer');
        });

        await check('an answer waiting for its owner\'s yes (checked.by "none"): no tick, and it says it was not checked', async () => {
            const none = { by: 'none', cross_family: false, reason: 'Nothing was run: its owner decides first.' };
            assert.strictEqual(reliabilityOf({ checked: none, evidence: EVIDENCE }).checked, false, '"none" names no checker');
            await setResult({ checked: none, evidence: [] });
            const line = checkLine((await t.get(`/tasks/${created.id}`, { as: kim })).text);
            assert.ok(line.includes('class="checked-line is-unchecked"') && line.includes('Not checked: shown as it was written.'), line);
            assert.ok(!line.includes('<svg') && !/Checked by/.test(line), 'never a green "Checked by None"');
        });

        await check('a checker that could not run: How it went has no green dot and no "passed" for its check', async () => {
            // The server-drawn attempts (a page without scripts, and the first paint): the check item's dot and the
            // attempt's badge said "passed" for a "Not checked" step, beside the muted "Not checked" line above it.
            t.providers.state.checkerDown = 'deepseek';
            t.providers.state.script = [{ content: 'A simple answer with no live facts.' }];
            try {
                const id = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Say hello' }, headers: SAME })).json().id;
                await t.waitFor(id);
                const task = (await t.get(`/api/v1/tasks/${id}`, { as: kim })).json();
                assert.strictEqual(task.result.checked, false, JSON.stringify(task.result.checked));
                const page = (await t.get(`/tasks/${id}`, { as: kim })).text;
                const attempts = (page.match(/<div class="attempts" id="attempts">[\s\S]*?<\/div>/) || [''])[0];
                const item = (attempts.match(/<li class="tl-item[^"]*"><span class="tl-k">Check<\/span><span class="tl-v">Not checked[\s\S]*?<\/li>/) || [''])[0];
                assert.ok(item, attempts);
                assert.ok(!/tl-ok|tl-err/.test(item), `a not-checked step is neither passed nor failed: ${item}`);
                assert.ok(!attempts.includes('>passed<'), `no "passed" badge: ${attempts}`);
                assert.ok(attempts.includes('>not checked<'), `the badge says it was not checked: ${attempts}`);
            } finally { t.providers.state.checkerDown = null; }
            // The same rule for the page's own script (js/task.js draws live checks with it when the shared session is not there).
            const { checkOutcome } = require('../public/js/task-events');
            assert.deepStrictEqual([
                checkOutcome({ step: 'check', text: 'Not checked: deepseek gave no verdict. The answer is shown as it was written.' }),
                checkOutcome({ step: 'check', text: 'Check failed by openai: wrong price', is_error: true }),
                checkOutcome({ step: 'check', text: 'Checked by deepseek: ok' }),
            ], ['unchecked', 'failed', 'passed']);
            // A passed check keeps its green dot and badge.
            const ok = (await t.get(`/tasks/${created.id}`, { as: kim })).text;
            const okAttempts = (ok.match(/<div class="attempts" id="attempts">[\s\S]*?<\/div>/) || [''])[0];
            assert.ok(/<li class="tl-item tl-ok"><span class="tl-k">Check<\/span>/.test(okAttempts) && okAttempts.includes('>passed<'), okAttempts);
        });

        await check('the compare page counts claims only for the run whose check had tool results', async () => {
            t.providers.state.script = [{ content: 'B is cheapest.' }];
            const other = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Which offer is cheapest, again?' }, headers: SAME })).json();
            await t.waitFor(other.id);
            const detail = [{ claim: 'A is cheapest', kind: 'fact', confidence: 'sure', evidence: ['E1'] }];
            await setResult({ checked: { ...CHECKED, claims: 1, grounded: 1, claims_detail: detail }, evidence: EVIDENCE });
            await s.db.query('UPDATE tasks SET result = $2::jsonb WHERE id = $1', [other.id, JSON.stringify({ ...base, answer: 'B is cheapest.',
                checked: { ...CHECKED, claims: 1, grounded: 1, claims_detail: [{ claim: 'B is cheapest', kind: 'fact', confidence: 'unverified', evidence: [] }] }, evidence: [] })]);
            const page = await t.get(`/tasks/${created.id}/compare/${other.id}`, { as: kim });
            assert.strictEqual(page.status, 200);
            const counts = page.text.match(/\d+ claims? checked[^<]*grounded/g) || [];
            assert.strictEqual(counts.length, 1, `one count, for the run with evidence: ${JSON.stringify(counts)}`);
            assert.ok(counts[0].includes('1 claim checked by DeepSeek Flash'), counts[0]);
        });

        await check('a run whose only tool call failed (a tool Tools no longer lists, or Search answering 5xx) has no tool results behind it', async () => {
            const ledger = createLedger();
            ledger.add({ tool: 'search_web', input: { query: 'offers' }, text: '{"error":"Search answered 502"}', data: { error: 'Search answered 502' } });
            ledger.add({ tool: 'run_tool', input: {}, text: 'stand-in timed out', error: true });
            assert.ok(ledger.forResult().every((e) => e.error === true), 'both failures are marked in the evidence log');
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: ledger.forResult() }).show, false);
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: [...ledger.forResult(), ...EVIDENCE] }).show, true, 'one real result is enough');
            // The counter-evidence search (runtime/brain/confidence.js) adds its own item: one Search answered 502 backs nothing.
            const models = { chat: async () => ({ text: '{"verdict":"unclear","why":"nothing"}', family: 'openai', cost_usd: 0 }) };
            const down = await confidence.challenge({ claim: { claim: 'A costs €4.51', confidence: 'unverified' }, evidence: [], models,
                search: async () => ({ text: '{"error":"Search answered 502"}', data: { error: 'Search answered 502' }, sources: [], isError: false }) });
            assert.strictEqual(down.item.error, true, JSON.stringify(down.item));
            assert.strictEqual(reliabilityOf({ checked: CHECKED, evidence: [down.item] }).show, false);
            const up = await confidence.challenge({ claim: { claim: 'A costs €4.51', confidence: 'unverified' }, evidence: [], models,
                search: async () => ({ text: 'A · €4.51/month', data: { results: [{ title: 'A' }] }, sources: [], isError: false }) });
            assert.ok(!up.item.error && reliabilityOf({ checked: CHECKED, evidence: [up.item] }).show, 'a counter-search that answered is a tool result');
            t.providers.state.script = [
                { content: 'Looking it up.', tool_calls: [{ id: 'f1', type: 'function', function: { name: 'run_tool', arguments: JSON.stringify({ tool: 'gone', input: { target: 'a.example' } }) } }] },
                { content: 'A is cheapest.' },
            ];
            t.providers.state.checkClaims = () => [{ claim: 'A is cheapest', kind: 'general', evidence: [], supported: true }];
            try {
                const failed = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Which offer is cheapest today?' }, headers: SAME })).json();
                await t.waitFor(failed.id);
                const task = (await t.get(`/api/v1/tasks/${failed.id}`, { as: kim })).json();
                assert.strictEqual(task.state, 'succeeded', JSON.stringify(task.error));
                assert.ok(task.result.evidence.length >= 1 && task.result.evidence.every((e) => e.error === true), JSON.stringify(task.result.evidence));
                assert.strictEqual(reliabilityOf(task.result).show, false, 'an error is not a tool result to ground a claim in');
                const line = checkLine((await t.get(`/tasks/${failed.id}`, { as: kim })).text);
                assert.ok(line.includes('no tool results, so no reliability shown') && !/grounded/.test(line), line);
                const turn = await t.get(`/chat/turn/${failed.id}`, { as: kim });
                assert.ok(!turn.text.includes('claim checked'), 'the chat does not count it either');
            } finally { t.providers.state.checkClaims = null; }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
