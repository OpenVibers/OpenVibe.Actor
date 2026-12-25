'use strict';
/**
 * The Console folded into the chat (one-agent system, stage 1: the owner, 11-12, "having this thing on the console
 * doesn't make any sense … you should just chat with it"). /console answers 301 to /chat, carrying the Frame's "Ask
 * Actor" prefill (?ask= and ?from=) into the composer; its one non-conversation page, /me/spend, stays. The APIs and
 * pages the console linked to (approvals, your agents, computers and robots) are kept.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const personal = require('../server/agents/personal');
const approvals = require('../server/agents/approvals');

(async () => {
    const t = await boot();
    try {
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const owner = `user:${ada.subject}`;

        await check('/console answers 301 to the chat, signed in or not, and keeps no page of its own', async () => {
            const out = await t.get('/console');
            assert.strictEqual(out.status, 301, 'a permanent redirect');
            assert.strictEqual(out.headers.get('location'), '/chat');
            assert.ok(!/<h1>Console<\/h1>/.test(out.text), 'no console markup');
            const mine = await t.get('/console', { as: ada });
            assert.strictEqual(mine.status, 301);
            assert.strictEqual(mine.headers.get('location'), '/chat');
        });

        await check('?ask= and ?from= go to the chat composer, escaped, and nothing runs; another site\'s address is dropped', async () => {
            const before = (await t.ctx.s.db.maybe('SELECT count(*)::int AS n FROM tasks')).n;
            const q = `?ask=${encodeURIComponent('Summarise <this> & explain')}&from=${encodeURIComponent('https://openvibe.wiki/s/openvibe/actor')}`;
            const r = await t.get(`/console${q}`, { as: ada });
            assert.strictEqual(r.status, 301);
            assert.strictEqual(r.headers.get('location'), `/chat?ask=${encodeURIComponent('Summarise <this> & explain\n\n(On this page: https://openvibe.wiki/s/openvibe/actor)')}`);
            const chat = await t.get(r.headers.get('location'), { as: ada });
            assert.strictEqual(chat.status, 200);
            assert.ok(chat.text.includes('>Summarise &lt;this&gt; &amp; explain\n\n(On this page: https://openvibe.wiki/s/openvibe/actor)</textarea>'), 'escaped, in the fallback box and data-text');
            const foreign = await t.get(`/console?ask=hi&from=${encodeURIComponent('https://evil.example/x')}`);
            assert.strictEqual(foreign.headers.get('location'), '/chat?ask=hi', 'another site\'s address is not carried');
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT count(*)::int AS n FROM tasks')).n, before, 'nothing ran');
        });

        await check('/me/spend: the last 30 days as bars and a table, signed in only; it is linked from Settings', async () => {
            await store.addSpend(t.ctx.s, owner, 0.0012, { tasks: 2 });
            const r = await t.get('/me/spend', { as: ada });
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<h1>Spend<\/h1>/);
            assert.match(r.text, /Last 30 days: <b>\$0\.0012<\/b>, 2 tasks/);
            assert.strictEqual((r.text.match(/class="cn-bar"/g) || []).length, 30);
            assert.strictEqual((await t.get('/me/spend')).status, 302, 'signed out: sign in first');
            assert.match((await t.get('/chat/settings', { as: ada })).text, /href="\/me\/spend"/, 'Settings links it');
        });

        await check('the chat panel’s Waiting queue: exact counts (approvals + suggestions), one-tap approve, only the person’s own', async () => {
            const cyd = t.network.addUser('cyd');
            const cydOwner = `user:${cyd.subject}`;
            const agent = (await personal.create(t.ctx.s, t.config, cydOwner, { name: 'Cyd helper', instructions: 'Help Cyd.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            assert.ok(agent, 'cyd’s agent created');
            const p1 = await personal.addProposal(t.ctx.s, cydOwner, agent.id, 'Always cite the source line');
            await personal.addProposal(t.ctx.s, cydOwner, agent.id, 'Second suggestion for cyd');
            const p3 = await personal.addProposal(t.ctx.s, cydOwner, agent.id, 'Dismissed suggestion for cyd');
            await personal.decide(t.ctx.s, cydOwner, agent.id, p3.id, 'dismiss');
            assert.ok(p1 && p1.state === 'pending', 'a suggestion is pending');
            for (let i = 0; i < 105; i++) {
                await approvals.request(t.ctx.s, { owner: cydOwner, kind: 'codes.task', summary: `Cyd approval ${i}`, payload: { task: 'x' } });
            }
            for (let i = 0; i < 25; i++) {
                const id = t.ctx.s.newId('tsk');
                await store.insertTask(t.ctx.s, { id, requester: cydOwner, task: `Running ${i}`, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso() });
                await store.updateTask(t.ctx.s, id, { state: 'running' });
            }
            const r = await t.get('/chat', { as: cyd });
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /Waiting for you <span class="ct-count">107<\/span>/, 'exact count: 105 approvals + 2 suggestions, not a capped list length');
            assert.ok(r.text.includes('(105 approvals · 2 suggestions)'), 'the count breaks down by kind');
            assert.ok(r.text.includes('Always cite the source line'), 'a pending suggestion is listed on the chat');
            assert.ok(r.text.includes('Cyd approval'), 'a pending approval is listed');
            assert.ok(/action="\/me\/approvals\/apr_/.test(r.text), 'approvals carry the one-tap decide form');
            assert.ok(r.text.includes('+5 more running'), 'the Now count is exact past the 20-row strip');
            await approvals.request(t.ctx.s, { owner: `user:${bo.subject}`, kind: 'codes.task', summary: 'Bo private approval', payload: { task: 'y' } });
            const boPage = await t.get('/chat', { as: bo });
            assert.ok(!boPage.text.includes('Cyd approval') && !boPage.text.includes('Always cite the source line'), 'another person’s waiting queue never shows');
            assert.match(boPage.text, /Waiting for you <span class="ct-count">1<\/span>/, 'bo sees exactly his own one');
        });

        await check('the Waiting strip’s controls fit each approval kind, and /chat/waiting serves the same strip', async () => {
            const spend = require('../server/agents/spend');
            const dee = t.network.addUser('dee');
            const deeOwner = `user:${dee.subject}`;
            const agent = (await personal.create(t.ctx.s, t.config, deeOwner, { name: 'Dee helper', instructions: 'Help Dee.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await spend.setAllowance(t.ctx.s, deeOwner, agent.id, 1000);
            const req = (kind, summary, payload) => approvals.request(t.ctx.s, { owner: deeOwner, agentId: agent.id, kind, summary, payload });
            await req('device.camera', 'Dee camera ask', { why: 'see the desk' });
            await req('device.location', 'Dee location ask', { why: 'where are you' });
            await req('money', 'Dee tip ask', { spend: 'tip', amount: 250, to: 'usr_01JZ0000000000000000000SAM', to_label: 'Sam Streamer', reason: 'great stream' });
            await req('codes.task', 'Dee ordinary ask', { task: 'x' });
            const r = await t.get('/chat', { as: dee });
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /Waiting for you <span class="ct-count">4<\/span>/, 'exact count over the four seeded asks');
            // Device asks are answered with a photo/location on their own page; the strip offers no bare Approve (it would 422).
            assert.ok(r.text.includes('Answer with a photo'), 'the camera row says how it is answered');
            assert.ok(r.text.includes('Share location'), 'the location row says how it is answered');
            // A tip names amount, recipient and remaining allowance, and its button says Pay.
            assert.ok(r.text.includes('Pay 250 Vibes to Sam Streamer'), 'the tip row names amount and recipient');
            assert.ok(r.text.includes('1000 of 1000 Vibes left this week'), 'the tip row shows the allowance left');
            assert.ok(/<button type="submit" name="decision" value="approve">Pay<\/button>/.test(r.text), 'the tip button says Pay');
            assert.strictEqual((r.text.match(/<button type="submit" name="decision" value="approve">Approve<\/button>/g) || []).length, 1, 'only the ordinary ask keeps the plain Approve label');
            assert.strictEqual((r.text.match(/value="decline">Decline<\/button>/g) || []).length, 4, 'every ask can still be declined in place');
            const frag = await t.get('/chat/waiting', { as: dee });
            assert.strictEqual(frag.status, 200);
            assert.match(frag.text, /data-ct-queue/, 'the fragment is the strip the chat paints in');
            assert.ok(frag.text.includes('Pay 250 Vibes to Sam Streamer'), 'the fragment carries the same per-kind controls');
            assert.strictEqual((await t.get('/chat/waiting')).status, 401, 'signed out gets no strip');
            // A non-tip money step approves for a retry and pays nothing here (its own strip, one ask).
            const eli = t.network.addUser('eli');
            const eliOwner = `user:${eli.subject}`;
            const eliAgent = (await personal.create(t.ctx.s, t.config, eliOwner, { name: 'Eli helper', instructions: 'Help Eli.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await approvals.request(t.ctx.s, { owner: eliOwner, agentId: eliAgent.id, kind: 'money', summary: 'Eli money ask', payload: { spend: 'charge', amount: 40 } });
            const eliPage = await t.get('/chat/waiting', { as: eli });
            assert.ok(/<button type="submit" name="decision" value="approve">Approve for a retry<\/button>/.test(eliPage.text), 'non-tip money approves for a retry, never pays here');
            assert.ok(!eliPage.text.includes('>Pay<'), 'no Pay button where nothing is paid');
            const other = await t.get('/chat/waiting', { as: ada });
            assert.ok(!other.text.includes('Dee tip ask') && !other.text.includes('Sam Streamer'), 'another person’s strip stays empty of Dee’s asks');
        });

        await check('a queue that cannot be read is said so (503 / "could not be loaded"), never shown as empty', async () => {
            const fay = t.network.addUser('fay');
            const fayOwner = `user:${fay.subject}`;
            await approvals.request(t.ctx.s, { owner: fayOwner, kind: 'codes.task', summary: 'Fay pending ask', payload: { task: 'x' } });
            assert.match((await t.get('/chat/waiting', { as: fay })).text, /Fay pending ask/, 'readable: the ask is listed');
            const count = approvals.pendingCount;
            approvals.pendingCount = async () => { throw new Error('database unavailable'); };
            try {
                const frag = await t.get('/chat/waiting', { as: fay });
                assert.strictEqual(frag.status, 503, 'the fragment is an error, so an open page keeps the strip it has');
                assert.strictEqual(frag.text, '');
                const page = await t.get('/chat', { as: fay });
                assert.strictEqual(page.status, 200, 'the chat itself still opens');
                assert.match(page.text, /What is waiting could not be loaded/, 'the page says it could not read the queue');
                assert.ok(!/data-ct-queue hidden/.test(page.text), 'the strip is not hidden as if nothing waited');
            } finally { approvals.pendingCount = count; }
        });

        await check('a step the detail page cautions about is never approved in one tap from a clipped summary', async () => {
            const gus = t.network.addUser('gus');
            const gusOwner = `user:${gus.subject}`;
            const agent = (await personal.create(t.ctx.s, t.config, gusOwner, { name: 'Gus helper', instructions: 'Help Gus.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            const del = await approvals.request(t.ctx.s, { owner: gusOwner, agentId: agent.id, kind: 'codes.task', summary: 'Delete the old backups', payload: { task: 'rm the backups' } });
            const pw = await approvals.request(t.ctx.s, { owner: gusOwner, agentId: agent.id, kind: 'computer.input', summary: 'Type the bank password', payload: {}, categories: ['password'] });
            const mail = await approvals.request(t.ctx.s, { owner: gusOwner, agentId: agent.id, kind: 'send', summary: 'Reply to Sam', payload: { draft: 'Hi' }, fabricReplyKey: 'fabric:reply:1' });
            const plain = await approvals.request(t.ctx.s, { owner: gusOwner, agentId: agent.id, kind: 'codes.task', summary: 'Read the examples', payload: { task: 'x' } });
            const frag = (await t.get('/chat/waiting', { as: gus })).text;
            const row = (a) => frag.match(new RegExp(`<li[^>]*data-ct-panel-row="${a.id}"[^>]*>.*?</li>`, 's'))[0];
            for (const [a, words] of [[del, /deletes something/], [pw, /password/], [mail, /sends a reply/]]) {
                assert.doesNotMatch(row(a), /value="approve"/, a.summary + ': no one-tap Approve');
                assert.match(row(a), words, a.summary + ': says why');
                assert.match(row(a), /value="decline">Decline/, a.summary + ': can still be declined in place');
                assert.match(row(a), new RegExp(`href="/me/approvals/${a.id}"`), a.summary + ': links to the whole request');
            }
            assert.match(row(plain), /value="approve">Approve</, 'an ordinary ask keeps its one tap');
        });

        await check('the Now count is the list’s own predicate: a running task off the lists is counted, not dropped', async () => {
            const hal = t.network.addUser('hal');
            const halOwner = `user:${hal.subject}`;
            for (let i = 0; i < 21; i++) {
                const id = t.ctx.s.newId('tsk');
                await store.insertTask(t.ctx.s, { id, requester: halOwner, task: `Hal running ${i}`, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso() });
                await store.updateTask(t.ctx.s, id, { state: 'running', ...(i === 0 ? { hidden_at: t.ctx.s.iso() } : {}) });
            }
            assert.strictEqual(await store.liveCount(t.ctx.s, halOwner, ['running', 'verifying']), 21, 'the hidden one still spends, so it counts');
            const now = (await t.get('/chat/now', { as: hal })).text;
            assert.strictEqual((now.match(/class="ct-now-item"/g) || []).length, 20);
            assert.match(now, /\+1 more running/, 'the oldest (off the lists) is the "+1", exactly');
            const count = store.liveCount;
            store.liveCount = async () => { throw new Error('database unavailable'); };
            try {
                assert.match((await t.get('/chat/now', { as: hal })).text, /More may be running/, 'an unreadable count says it may be more, never "none"');
            } finally { store.liveCount = count; }
        });

        await check('the pages and modules the console used are still here (approvals, agents, computers, robots)', async () => {
            assert.strictEqual(typeof require('../server/http/console-pages').createConsolePages, 'function');
            assert.strictEqual(typeof require('../server/http/memory-pages').createMemoryPages, 'function');
            for (const mod of ['../server/agents/computers', '../server/agents/robots', '../server/agents/approvals', '../server/agents/personal']) {
                assert.ok(Object.keys(require(mod)).length, `${mod} still exports its API`);
            }
            assert.strictEqual((await t.get('/me/approvals', { as: ada })).status, 200);
            assert.strictEqual((await t.get('/me/agents', { as: ada })).status, 200);
            assert.match((await t.get('/memory', { as: ada })).text, /href="\/chat\/settings"/, 'the old Console link is Settings');
            // A whole word: a content hash in the page (a script's ?v=) may hold the letters a, d, a (12-09, Shared 4.380.0).
            assert.ok(!/\bada\b/.test((await t.get('/chat', { as: bo })).text), 'the Now strip is the person\'s own');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
