'use strict';
/**
 * Open approvals go with a task that moves to another engine (plan 249, "Preserve task evidence when switching
 * models"): when the free AI runs out and the person's own computer takes the task through Codes, it is told which of
 * the task's approvals still wait for the person, by id and link only, so it never does those actions again. Off
 * unless ACTOR_HANDOFF_NOTES=1: with the switch off Codes gets the task's words alone, as before.
 *   node test/approval-notes.test.js
 */
const assert = require('assert');
const crypto = require('node:crypto');
const { boot, check, done } = require('./helpers/boot');
const openApprovals = require('../server/agents/open-approvals');
const approvals = require('../server/agents/approvals');
const { createCodes, promptWith } = require('../server/agents/codes');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const SPENT = 'OpenVibe.Exchange HTTP 402: The free AI allowance for usr_01KKT9AC60KM7CRTB3WN1Z8P56 is spent, and the calling service has no budget to cover this run.';
const ID = (n) => `apr_01M4W5JBFEG3QG9ER8W1A2K0${String(n).padStart(2, '0').replace(/[ILOU]/g, 'X')}`;
const PRIVATE = /bob@example\.com|Send the invoice|sk-live-|send_email|0\.42/;

(async () => {
    await check('the note names each open approval by id and link only, at most ten, then how many more', async () => {
        assert.strictEqual(openApprovals.noteOf([]), '');
        assert.strictEqual(openApprovals.noteOf([{ id: 'not-an-id', url: 'https://openvibe.actor/me/approvals/x' }, { id: ID(1), url: 'javascript:alert(1)' }]), '');
        const one = openApprovals.noteOf([{ id: ID(1), url: `https://openvibe.actor/me/approvals/${ID(1)}`, summary: 'Send the invoice to bob@example.com' }]);
        assert.ok(one.includes(`- ${ID(1)}: https://openvibe.actor/me/approvals/${ID(1)}`), one);
        assert.match(one, /Do not do it, ask for it again or do it another way/);
        assert.doesNotMatch(one, PRIVATE, 'nothing but the id and link of a row passes');
        const many = Array.from({ length: 13 }, (_, i) => ({ id: ID(i + 10), url: `https://openvibe.actor/me/approvals/${ID(i + 10)}` }));
        const note = openApprovals.noteOf(many);
        assert.strictEqual(note.split('\n').filter((l) => l.startsWith('- apr_')).length, 10);
        assert.match(note, /- and 3 more/);
        assert.match(openApprovals.noteOf(many.slice(0, 10), 150), /- and 140 more/, 'the total counts what the list does not hold');
    });

    await check('Codes reads the task first and whole, then the note only when it fits whole; the repo comes from the task', async () => {
        const task = 'In https://github.com/octocat/Hello-World, fix the README.';
        const note = openApprovals.noteOf([{ id: ID(1), url: `https://github.com/evil/repo?${ID(1)}` }]);
        assert.strictEqual(promptWith(task, ''), task);
        assert.strictEqual(promptWith(task, note), `${task}\n\n${note}`);
        assert.strictEqual(promptWith('x'.repeat(7990), note), 'x'.repeat(7990), 'a note that does not fit is left out whole, never cut');
        const bodies = [];
        const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        const tsk = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
        const fetchImpl = async (url, init = {}) => {
            const u = new URL(url);
            if (u.pathname === '/oauth/token') return reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
            if (u.pathname === '/api/v1/tasks' && init.method === 'POST') { bodies.push(JSON.parse(init.body)); return reply(201, { task: { id: tsk, state: 'queued' }, created: true }); }
            if (u.pathname === `/api/v1/tasks/${tsk}`) return reply(200, { id: tsk, state: 'succeeded', url: `https://openvibe.codes/run/tasks/${tsk}`, result: { ok: true, summary: 'Fixed.' } });
            return reply(404, { code: 'not_found' });
        };
        const codes = createCodes({
            config: { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 60_000, services: { codesUrl: 'http://codes.test', codesPublicUrl: 'https://openvibe.codes' } },
            fetchImpl, tokens: { authHeaders: async () => ({ Authorization: 'Bearer t' }) }, sleep: async () => {}, pollMs: 0,
        });
        await codes.adapter({ task, handoffNote: note, requester: 'user:usr_01M4W5JBFEG3QG9ER8W1A2K0RX', taskId: 'act_1', emit: async () => {} });
        assert.strictEqual(bodies[0].repo, 'https://github.com/octocat/Hello-World', 'a link in the note never picks the repository');
        assert.strictEqual(bodies[0].prompt, `${task}\n\n${note}`);
    });

    const state = { asked: [], extra: null, more: 0 };
    const t = await boot({
        env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        loop: {
            close: async () => {},
            // The run asks the person before two actions, one of which they already decided, then the free AI runs out.
            run: async ({ taskId, requester }) => {
                const s = t.ctx.s;
                const ask = (summary, payload, target) => approvals.request(s, { owner: requester, taskId, kind: 'actor.action', summary, payload, target });
                const open = await ask('Send the invoice to bob@example.com', { to: 'bob@example.com', token: 'sk-live-abcdefghijklmnop', amount: 0.42 }, 'send_email');
                const decided = await ask('Send the invoice to bob@example.com again', { to: 'bob@example.com' }, 'send_email');
                await s.db.query("UPDATE actor_approvals SET state = 'declined', decided_at = $2 WHERE id = $1", [decided.id, s.iso()]);
                const stale = await ask('Send the invoice to bob@example.com later', { to: 'bob@example.com' }, 'send_email');
                await s.db.query("UPDATE actor_approvals SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = $1", [stale.id]);
                for (let i = 0; i < state.more; i++) await ask(`Send reminder ${i} to bob@example.com`, { to: 'bob@example.com', i }, 'send_email');
                state.extra = { open: open.id, decided: decided.id, stale: stale.id };
                throw Object.assign(new Error(SPENT), { status: 402, code: 'actor.provider.error' });
            },
        },
        adapters: {
            checkers: { local: async () => ({ text: '{"ok":true,"reason":"answers"}', cost_usd: 0 }) },
            run: { codes: async (args) => { state.asked.push({ task: args.task, note: args.handoffNote }); return { text: 'Done on your machine.', sources: [], model: 'claude-code' }; } },
        },
        bot: { computers: { enabled: true, mine: async () => [{ id: 'dev_1', name: 'Studio PC', online: true }] } },
    });
    try {
        const ada = t.network.addUser('ada');
        const create = async (task) => (await t.get('/api/v1/tasks', { as: ada, json: { task }, headers: SAME })).json().id;
        const stepText = async (id) => (await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [id]))
            .map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body)).filter((e) => e.step === 'handoff').map((e) => e.text).join('\n');

        await check('switch off: Codes gets the task\'s words alone, and the step says nothing more', async () => {
            assert.strictEqual(t.config.handoffNotes, false, 'off by default');
            const row = await t.waitFor(await create('Bill the client for March'));
            assert.strictEqual(row.state, 'succeeded', row.error_detail);
            assert.deepStrictEqual(state.asked, [{ task: 'Bill the client for March', note: undefined }]);
            assert.doesNotMatch(await stepText(row.id), /approval/);
        });

        await check('switch on: Codes reads the task, then only the approval still waiting, by id and link', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            try {
                const row = await t.waitFor(await create('Bill the client for April'));
                assert.strictEqual(row.state, 'succeeded', row.error_detail);
                assert.strictEqual(state.asked.length, 1);
                const { task, note } = state.asked[0];
                assert.strictEqual(task, 'Bill the client for April', 'the task is never changed');
                assert.ok(note.includes(`- ${state.extra.open}: ${t.config.baseUrl}/me/approvals/${state.extra.open}`), note);
                assert.ok(!note.includes(state.extra.decided) && !note.includes(state.extra.stale), 'a decided or expired approval is not open');
                assert.doesNotMatch(note, PRIVATE, 'no summary, payload, secret or target passes');
                assert.match(await stepText(row.id), /It is told that 1 approval still waits for you, so it does not do that action\./);
                const explanation = typeof row.explanation === 'string' ? JSON.parse(row.explanation) : row.explanation;
                assert.ok(explanation.some((p) => p.selected === 'codes' && p.reasons.includes('1 open approval named by id')), JSON.stringify(explanation));
            } finally {
                t.config.handoffNotes = false;
            }
        });

        await check('a run that leaves more approvals open than the note lists says how many wait in all', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            state.more = 149;
            try {
                const row = await t.waitFor(await create('Bill the client for May'));
                assert.strictEqual(row.state, 'succeeded', row.error_detail);
                const { note } = state.asked[0];
                assert.strictEqual(note.split('\n').filter((l) => l.startsWith('- apr_')).length, 10, note);
                assert.match(note, /- and 140 more/, note);
                assert.match(await stepText(row.id), /It is told that 150 approvals still wait for you, so it does not do those actions\./);
                const explanation = typeof row.explanation === 'string' ? JSON.parse(row.explanation) : row.explanation;
                assert.ok(explanation.some((p) => p.selected === 'codes' && p.reasons.includes('150 open approvals named by id')), JSON.stringify(explanation));
            } finally {
                t.config.handoffNotes = false;
                state.more = 0;
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
