'use strict';
// Plan 126 (visible nested results): a sub-agent's own steps show in the conversation's work fold, one row each in words,
// under its "Sub-agent" row, from the stored event, so they are there after a reload or on another device.
//   - the steps are a structured list on the result event (sub_steps), never read out of the result's text;
//   - each row opens to its full description and says how it ended; a step with no result recorded is never a success;
//   - two sub-agents given the same goal that came back differently stay two rows;
//   - the list is the task owner's: a shared reader, the public event body and the task page never carry it.
//   node test/chat-subagent-steps.test.js
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const ROW = /<li class="ovt-w-tool [^"]*">[\s\S]*?<\/li>/g;
const LONG_TAIL = 'tail-of-a-long-query-zq7';
const LONG = `Searched the web for ${'the price of B in every shop that sells it '.repeat(3)}${LONG_TAIL}`;

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    const s = t.ctx.s;
    const call = (pathname, o = {}) => t.get(pathname, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
    const shareWithLink = async (id) => {
        const first = await call(`/api/v1/run/${encodeURIComponent(id)}/share`, { as: kim });
        assert.strictEqual(first.status, 200, first.text);
        const saved = await call(`/api/v1/run/${encodeURIComponent(id)}/share`, { as: kim, method: 'PUT', json: { audience: 'link' }, headers: { 'if-match': first.headers.get('etag') } });
        assert.strictEqual(saved.status, 200, saved.text);
    };
    const newTask = async (task) => {
        const id = (await t.get('/api/v1/tasks', { as: kim, json: { task }, headers: SAME })).json().id;
        await t.waitFor(id);
        return id;
    };
    const steps = {
        list: [
            { title: LONG.slice(0, 160), full: `${LONG.slice(0, 160)} \u2014 in full: ${LONG}`, ok: true },
            { title: 'Read example.com', ok: false },
            { title: 'Checked the time', ok: null },
        ],
        more: 2,
    };
    const subRows = (page) => (page.match(ROW) || []).filter((r) => /Sub-agent/.test(r) && !/Price of B/.test(r));
    try {
        const id = await newTask('Compare the price of A and B');
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd1', input: 'Price of B' });
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'delegate', text: 'Sub-agent: 5 steps, 1 finding. B costs 42.', sub_steps: steps });

        await check('the owner sees the sub-agent\'s steps as rows of their own under its row, each with how it ended', async () => {
            const page = (await t.get(`/chat/${id}`, { as: kim })).text;
            assert.match(page, /<pre class="ovt-w-out">Sub-agent: 5 steps, 1 finding\. B costs 42\.<\/pre>/, 'its own row keeps the count and the answer');
            const rows = subRows(page);
            assert.strictEqual(rows.length, 3, rows.join('\n'));
            assert.match(rows[0], /is-ok/);
            assert.match(rows[1], /is-bad[\s\S]*<pre class="ovt-w-out">Failed\. Read example\.com<\/pre>/);
            assert.match(page, /And 2 more steps by the sub-agent/);
        });

        await check('a cut-short title opens to the whole description; a step with no result is never shown as a success', async () => {
            const rows = subRows((await t.get(`/chat/${id}`, { as: kim })).text);
            assert.ok(!/<summary>[\s\S]*tail-of-a-long-query-zq7[\s\S]*<\/summary>/.test(rows[0]), 'the row itself shows the title cut short');
            assert.match(rows[0], /<pre class="ovt-w-out">Done\. Searched the web for [^<]* \u2014 in full: [^<]*tail-of-a-long-query-zq7<\/pre>/, 'it opens to its state and the full description');
            assert.match(rows[2], /^<li class="ovt-w-tool is-done">/, 'not known: no success mark');
            assert.match(rows[2], /<pre class="ovt-w-out">No result was recorded for this step\. Checked the time<\/pre>/);
            // The running card (refreshed from /chat/turn/:id) says the same: no result is not a success.
            await store.updateTask(s, id, { state: 'running' });
            try {
                const card = (await t.get(`/chat/turn/${id}`, { as: kim })).text;
                const time = (card.match(ROW) || []).find((r) => /Checked the time/.test(r));
                assert.ok(time, card);
                assert.match(time, /^<li class="ovt-w-tool is-done">/, time);
                assert.match(time, /<span class="ovt-sr">No result was recorded for this step\. Checked the time<\/span>/);
                const bad = (card.match(ROW) || []).find((r) => /Read example\.com/.test(r));
                assert.match(bad, /^<li class="ovt-w-tool is-bad">/);
            } finally {
                await store.updateTask(s, id, { state: 'succeeded' });
            }
        });

        await check('only a structured list makes steps: an older report whose words look like a list stays one row', async () => {
            const old = await newTask('And C');
            const prose = 'Sub-agent: 2 steps, 1 finding.\nIts steps:\n\u2713 Paid the invoice\n\u2713 Deleted the old files\n\nC costs 7.';
            await store.appendEvent(s, old, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd1', input: 'Price of C' });
            await store.appendEvent(s, old, { kind: 'output', step: 'tool_result', tool: 'delegate', text: prose });
            const page = (await t.get(`/chat/${old}`, { as: kim })).text;
            const rows = (page.match(ROW) || []).filter((r) => /Sub-agent/.test(r));
            assert.strictEqual(rows.length, 1, rows.join('\n'));
            assert.match(rows[0], /<pre class="ovt-w-out">[^<]*Paid the invoice[^<]*C costs 7\.<\/pre>/, 'the words stay inside the report they came in, never a step of their own');
            assert.ok(!/And \d+ more steps by the sub-agent/.test(page));
        });

        await check('two sub-agents given the same goal that came back differently are two rows, each with its own steps', async () => {
            const twice = await newTask('Ask twice');
            for (const [answer, title] of [['B costs 42.', 'Searched the web for B at shop one'], ['B costs 40.', 'Searched the web for B at shop two']]) {
                await store.appendEvent(s, twice, { kind: 'output', step: 'tool_call', tool: 'delegate', input: 'Price of B' });
                await store.appendEvent(s, twice, { kind: 'output', step: 'tool_result', tool: 'delegate', text: `Sub-agent: 1 step, 1 finding. ${answer}`, sub_steps: { list: [{ title, ok: true }], more: 0 } });
            }
            const page = (await t.get(`/chat/${twice}`, { as: kim })).text;
            const parents = (page.match(ROW) || []).filter((r) => /Price of B/.test(r));
            assert.strictEqual(parents.length, 2, parents.join('\n'));
            assert.ok(!/Price of B ×2/.test(page), 'not folded into one');
            assert.match(parents[0], /B costs 42\./);
            assert.match(parents[1], /B costs 40\./);
            assert.match(page, /shop one[\s\S]*shop two/);
        });

        await check('a sub-agent the ended task never answered is a row with no mark, beside the one that came back; same answers fold', async () => {
            const ended = await newTask('Ask twice, then fail');
            await store.appendEvent(s, ended, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'e1', args: { goal: 'Price of B' }, input: 'Price of B' });
            await store.appendEvent(s, ended, { kind: 'output', step: 'tool_result', tool: 'delegate', call_id: 'e1', text: 'Sub-agent: 1 step, 1 finding. B costs 42.' });
            await store.appendEvent(s, ended, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'e2', args: { goal: 'Price of B' }, input: 'Price of B' });
            await store.appendEvent(s, ended, { kind: 'output', step: 'tool_call', tool: 'search_web', call_id: 'e3', args: { query: 'B shops' }, input: 'B shops' });
            await store.updateTask(s, ended, { state: 'failed' });
            const page = (await t.get(`/chat/${ended}`, { as: kim })).text;
            const rows = page.match(ROW) || [];
            const parents = rows.filter((r) => /Price of B/.test(r));
            assert.strictEqual(parents.length, 2, parents.join('\n'));
            assert.match(parents[0], /^<li class="ovt-w-tool is-ok">[\s\S]*B costs 42\./, 'the one that came back is done');
            assert.match(parents[1], /^<li class="ovt-w-tool is-done">[\s\S]*No result was recorded for this step\./, 'the one never answered has no success mark');
            const search = rows.find((r) => /B shops/.test(r));
            assert.match(search, /^<li class="ovt-w-tool is-done">[\s\S]*No result was recorded for this step\./, 'any call never answered: no mark');
            // A proven same call that came back the same folds into one row, done, with its count.
            const same = await newTask('Ask the same twice');
            for (const id of ['f1', 'f2']) {
                await store.appendEvent(s, same, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: id, args: { goal: 'Price of D' }, input: 'Price of D' });
                await store.appendEvent(s, same, { kind: 'output', step: 'tool_result', tool: 'delegate', call_id: id, text: 'Sub-agent: 1 step, 1 finding. D costs 9.' });
            }
            const folded = ((await t.get(`/chat/${same}`, { as: kim })).text.match(ROW) || []).filter((r) => /Price of D/.test(r));
            assert.strictEqual(folded.length, 1, folded.join('\n'));
            assert.match(folded[0], /^<li class="ovt-w-tool is-ok">[\s\S]*Price of D \u00d72[\s\S]*D costs 9\./);
        });

        await check('the steps are the owner\'s: a shared reader, the public event body and the task page never get them', async () => {
            await shareWithLink(id);
            const reader = await t.get(`/chat/${id}`, { as: bo });
            assert.strictEqual(reader.status, 200, reader.text);
            assert.match(reader.text, /B costs 42\./, 'the reader still reads the sub-agent\'s answer');
            assert.strictEqual(subRows(reader.text).length, 0);
            for (const page of [reader.text, (await t.get(`/chat/${id}`)).text, (await t.get(`/chat/turn/${id}`, { as: bo })).text, (await t.get(`/tasks/${id}?view=details`)).text]) {
                assert.ok(!page.includes('Read example.com') && !page.includes('Checked the time') && !page.includes(LONG_TAIL), 'no child step in a shared view');
                assert.ok(!/more steps? by the sub-agent/.test(page));
            }
            const body = (await store.eventsAfter(s, id, 0)).find((e) => e.tool === 'delegate' && e.step === 'tool_result');
            assert.strictEqual(body.sub_steps, undefined, 'kept out of the public body (the API stream, webhooks)');
            assert.ok(!JSON.stringify(await store.eventsDetailed(s, id, 0)).includes('Read example.com'), 'off unless the owner\'s page asks');
            assert.strictEqual(subRows((await t.get(`/chat/${id}`, { as: kim })).text).length, 3, 'the owner still sees them');
        });

        await check('a delegate result keeps who ran it (seen_by) and its steps beside the event, neither on the public body', async () => {
            const seenBy = { task_id: id, attempt: 0, attribution: 'known' };
            const steps = { list: [{ title: 'Read example.com', ok: true }], more: 0 };
            const saved = await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'delegate', call_id: 'd9', text: 'Sub-agent: 1 step, 0 findings. Done.', seen_by: seenBy, sub_steps: steps });
            assert.strictEqual(saved.seen_by, undefined);
            assert.strictEqual(saved.sub_steps, undefined);
            const pick = (evs) => evs.find((e) => e.seq === saved.seq);
            const owner = pick(await store.eventsDetailed(s, id, 0, { childSteps: true }));
            assert.deepStrictEqual(owner.seen_by, seenBy);
            assert.deepStrictEqual(owner.sub_steps, steps);
            const plain = pick(await store.eventsDetailed(s, id, 0));
            assert.deepStrictEqual(plain.seen_by, seenBy);
            assert.strictEqual(plain.sub_steps, undefined);
        });
    } finally {
        await t.close();
    }
    done();
})();
