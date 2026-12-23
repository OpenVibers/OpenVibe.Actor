'use strict';
// Plan 258: an answer's reliability ("4 claims, 4 grounded", "2 sure · 1 likely", "N claims checked") is shown only when
// a passed check had tool results in the evidence log to read the claims against. Without evidence the page says who
// checked it and no more; an answer no checker read gets no tick and says it was not checked.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { reliabilityOf } = require('../server/tasks/reliability');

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
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
