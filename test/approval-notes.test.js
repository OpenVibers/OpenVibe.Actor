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
const personal = require('../server/agents/personal');
const levels = require('../server/agents/levels');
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
        const long = promptWith('x'.repeat(7990), note);
        assert.ok(long.length <= 8000 && long.endsWith(`\n\n${note}`) && long.startsWith('x'.repeat(6000)), 'a task too long for both gives up its end: the note is never cut or left out');
        assert.strictEqual(promptWith('x'.repeat(9000), ''), 'x'.repeat(8000));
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
        env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_CODES_URL: 'http://127.0.0.1:9' },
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
            checkers: { local: async () => ({ text: '{"ok":true,"reason":"answers"}', cost_usd: 0 }), openai: async () => ({ text: '{"ok":true,"reason":"answers"}', cost_usd: 0 }) },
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

        await check('a task too long for the note still tells Codes, and the person, what waits', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            try {
                // Words that trip no always-ask rule (an "invoice" is money): a Codes task with no repository named then
                // starts at once, so this test reaches the note, not an approval asked before the hand-off.
                const words = `Bill the client for June. ${'Line the dates up. '.repeat(420)}`.slice(0, 7800);
                assert.strictEqual(words.length, 7800, 'too long for the task and the note together');
                assert.deepStrictEqual(levels.floorFor(levels.classify({ payload: { task: words } })), [], 'the words ask nothing first');
                const row = await t.waitFor(await create(words));
                assert.strictEqual(row.state, 'succeeded', row.error_detail);
                const { note } = state.asked[0];
                assert.ok(note && note.includes(`- ${state.extra.open}: ${t.config.baseUrl}/me/approvals/${state.extra.open}`), String(note));
                assert.ok(promptWith(words, note).endsWith(note), 'the prompt Codes gets ends with the whole note');
                assert.match(await stepText(row.id), /It is told that 1 approval still waits for you/);
            } finally {
                t.config.handoffNotes = false;
            }
        });

        await check('approvals that cannot be read are not taken as none: the task is not handed to Codes', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            const real = openApprovals.openFor;
            openApprovals.openFor = async () => { throw new Error('connection terminated'); };
            try {
                const row = await t.waitFor(await create('Bill the client for July'));
                assert.deepStrictEqual(state.asked, [], 'Codes is never told nothing while approvals may wait');
                assert.strictEqual(row.state, 'failed');
                const texts = (await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [row.id]))
                    .map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body)).map((e) => e.text || '').join('\n');
                assert.match(texts, /could not take it: the approvals this task still waits on could not be read/);
            } finally {
                openApprovals.openFor = real;
                t.config.handoffNotes = false;
            }
        });

        await check('another account\'s approval on the same task is never listed', async () => {
            const s = t.ctx.s;
            const bo = t.network.addUser('bo');
            const taskId = 'tsk_01M4XENCR31NXDJQYDCCW2J9R0';
            await approvals.request(s, { owner: `user:${bo.subject}`, taskId, kind: 'actor.action', summary: 'Send it', payload: {}, target: 'send_email' });
            const mine = await approvals.request(s, { owner: `user:${ada.subject}`, taskId, kind: 'actor.action', summary: 'Send it', payload: {}, target: 'send_email' });
            const got = await openApprovals.openFor(s, { owner: `user:${ada.subject}`, taskId, baseUrl: 'https://openvibe.actor' });
            assert.deepStrictEqual(got.open.map((a) => a.id), [mine.id]);
            assert.strictEqual(got.total, 1);
        });

        await check('approving the coding task the hand-off asked for tells Codes what still waits on the task that asked', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            try {
                const src = await t.waitFor(await create('Bill the client for August'));
                const waitingId = state.extra.open;
                const owner = `user:${ada.subject}`;
                const work = 'In https://github.com/octocat/Hello-World, fix the typo in the README.';
                const ask = await approvals.request(t.ctx.s, { owner, taskId: src.id, kind: 'codes.task', summary: 'Start a coding task on your machine in https://github.com/octocat/Hello-World', payload: { task: work } });
                state.asked = [];
                const out = await approvals.decide(t.ctx, owner, ask.id, 'approve');
                assert.ok(out.task, JSON.stringify(out));
                const done = await t.waitFor(out.task.id);
                const got = state.asked.find((a) => a.task === work);
                assert.ok(got, JSON.stringify({ asked: state.asked, state: done.state, error: done.error_detail, events: (await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [done.id])).map((r) => r.body) }));
                assert.ok(got.note && got.note.includes(`- ${waitingId}: ${t.config.baseUrl}/me/approvals/${waitingId}`), String(got.note));
                assert.ok(!got.note.includes(ask.id), 'the approval being answered is not one that waits');
                assert.doesNotMatch(got.note, PRIVATE);
                assert.match(await stepText(out.task.id) + (await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [out.task.id]))
                    .map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body)).map((e) => e.text || '').join('\n'), /It is told that 1 approval still waits for you/);
            } finally {
                t.config.handoffNotes = false;
            }
        });

        await check('two yeses at once start one coding task, and it is told what waits', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            try {
                const owner = `user:${ada.subject}`;
                const src = await t.waitFor(await create('Bill the client for October'));
                const waitingId = state.extra.open;
                const work = 'In https://github.com/octocat/Hello-World, fix the heading in the README.';
                const ask = await approvals.request(t.ctx.s, { owner, taskId: src.id, kind: 'codes.task', summary: 'Start a coding task on your machine in https://github.com/octocat/Hello-World', payload: { task: work } });
                state.asked = [];
                const both = await Promise.all([approvals.decide(t.ctx, owner, ask.id, 'approve'), approvals.decide(t.ctx, owner, ask.id, 'approve')]);
                // main's rule (#911): the request's own key gives the second yes the same task back, never a second one.
                const ids = both.map((o) => o.task && o.task.id);
                assert.ok(ids[0] && ids[0] === ids[1], JSON.stringify(both));
                await t.waitFor(ids[0]);
                assert.strictEqual((await approvals.get(t.ctx.s, owner, ask.id)).result_task_id, ids[0], 'the approval links the one task');
                const calls = state.asked.filter((a) => a.task === work);
                assert.strictEqual(calls.length, 1, JSON.stringify(state.asked));
                assert.ok(calls[0].note && calls[0].note.includes(waitingId), String(calls[0].note));
            } finally {
                t.config.handoffNotes = false;
            }
        });

        await check('a Feed task\'s approved coding task stays a Feed task, the request follows it, and it is told what waits', async () => {
            // main's rule (#924): a task a Feed request started keeps its via and the request follows the new task; the
            // hand-off note's link in the same insert does not change either.
            t.config.handoffNotes = true;
            state.asked = [];
            try {
                const s = t.ctx.s;
                const owner = `user:${ada.subject}`;
                const src = await t.waitFor(await create('Bill the client for December'));
                const waitingId = state.extra.open;
                await s.db.query("UPDATE tasks SET via = 'feed' WHERE id = $1", [src.id]);
                const scout = (await personal.create(s, t.config, owner, { name: 'Scout', instructions: 'Watch the Feed.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 5, schedule: 'off', status: 'active' })).row;
                await s.db.query('INSERT INTO actor_feed_approvals (owner, observe_id, agent_id, task_id, approved_at) VALUES ($1, $2, $3, $4, $5)', [owner, 'obs_note', scout.id, src.id, s.iso()]);
                const work = 'In https://github.com/octocat/Hello-World, fix the title in the README.';
                const ask = await approvals.request(s, { owner, taskId: src.id, kind: 'codes.task', summary: 'Start a coding task on your machine in https://github.com/octocat/Hello-World', payload: { task: work } });
                state.asked = [];
                const out = await approvals.decide(t.ctx, owner, ask.id, 'approve');
                assert.ok(out.task, JSON.stringify(out));
                await t.waitFor(out.task.id);
                assert.strictEqual((await s.db.maybe('SELECT via FROM tasks WHERE id = $1', [out.task.id])).via, 'feed', 'still a Feed task');
                assert.strictEqual((await s.db.maybe('SELECT task_id FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, 'obs_note'])).task_id, out.task.id, 'the request follows the new task');
                assert.strictEqual((await approvals.get(s, owner, ask.id)).result_task_id, out.task.id, 'the approval links it');
                const calls = state.asked.filter((a) => a.task === work);
                assert.strictEqual(calls.length, 1, JSON.stringify(state.asked));
                assert.ok(calls[0].note && calls[0].note.includes(`- ${waitingId}: ${t.config.baseUrl}/me/approvals/${waitingId}`), String(calls[0].note));
                assert.doesNotMatch(calls[0].note, PRIVATE);
            } finally {
                t.config.handoffNotes = false;
            }
        });

        await check('a Feed task\'s yes on a card that named another repository than its words asks once more, and Codes does not start', async () => {
            // The yes covers the card it was given on: one whose own repository is not the one the words go to is not
            // that decision, so the task it started asks for this work on a card of its own.
            t.config.handoffNotes = true;
            state.asked = [];
            try {
                const s = t.ctx.s;
                const owner = `user:${ada.subject}`;
                const src = await t.waitFor(await create('Bill the client for November'));
                await s.db.query("UPDATE tasks SET via = 'feed' WHERE id = $1", [src.id]);
                const work = 'In https://github.com/octocat/Hello-World, fix the footer in the README.';
                const ask = await approvals.request(s, { owner, taskId: src.id, kind: 'codes.task', summary: 'Start a coding task on your machine in https://github.com/octocat/Spoon-Knife', payload: { task: work }, target: require('../server/agents/actions').repoTarget('https://github.com/octocat/Spoon-Knife') });
                state.asked = [];
                const out = await approvals.decide(t.ctx, owner, ask.id, 'approve');
                assert.ok(out.task, JSON.stringify(out));
                await t.waitFor(out.task.id);
                assert.deepStrictEqual(state.asked.filter((a) => a.task === work), [], 'nothing reached the machine');
                const again = await s.db.many("SELECT state FROM actor_approvals WHERE owner = $1 AND task_id = $2 AND kind = 'codes.task'", [owner, out.task.id]);
                assert.deepStrictEqual(again.map((r) => r.state), ['pending'], 'it asks for this work on a card of its own');
            } finally {
                t.config.handoffNotes = false;
            }
        });

        await check('when the approvals behind an approved coding task cannot be read, Codes does not start it', async () => {
            t.config.handoffNotes = true;
            state.asked = [];
            const owner = `user:${ada.subject}`;
            const src = await t.waitFor(await create('Bill the client for September'));
            const work = 'In https://github.com/octocat/Hello-World, fix the spacing in the README.';
            const ask = await approvals.request(t.ctx.s, { owner, taskId: src.id, kind: 'codes.task', summary: 'Start a coding task on your machine in https://github.com/octocat/Hello-World', payload: { task: work } });
            state.asked = [];
            const real = openApprovals.openFor;
            openApprovals.openFor = async () => { throw new Error('connection terminated'); };
            try {
                const out = await approvals.decide(t.ctx, owner, ask.id, 'approve');
                assert.ok(out.task, JSON.stringify(out));
                const row = await t.waitFor(out.task.id);
                assert.deepStrictEqual(state.asked, [], 'Codes is never told nothing while approvals may wait');
                assert.strictEqual(row.state, 'failed');
                assert.match(String(row.error_detail), /could not be read/);
            } finally {
                openApprovals.openFor = real;
                t.config.handoffNotes = false;
            }
        });

        await check('a coding task the boot follows again is followed even when the approvals behind it cannot be read', async () => {
            // main's rule (#911): Actor restarting is not a Stop; the machine goes on and the boot follows the same Codes
            // task. Codes already has it under that key, so a failed read of the approvals behind it must not end it.
            t.config.handoffNotes = true;
            state.asked = [];
            const s = t.ctx.s;
            const owner = `user:${ada.subject}`;
            const src = await t.waitFor(await create('Bill the client for November'));
            const work = 'In https://github.com/octocat/Hello-World, fix the footer in the README.';
            const ask = await approvals.request(s, { owner, taskId: src.id, kind: 'codes.task', summary: 'Start a coding task on your machine in https://github.com/octocat/Hello-World', payload: { task: work } });
            const id = 'tsk_01M4XENCR31NXDJQYDCCW2J9F1';
            const at = new Date().toISOString();
            await s.db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at, agent, level)
                VALUES ($1, $2, $3, 'balanced', 0, 1, 'running', $4, 'codes', 'full')`, [id, owner, work, at]);
            await s.db.query("UPDATE actor_approvals SET state = 'approved', decided_at = $2, result_task_id = $3 WHERE id = $1", [ask.id, at, id]);
            await s.db.query('INSERT INTO task_events (task_id, seq, body) VALUES ($1, 1, $2::jsonb)', [id,
                JSON.stringify({ kind: 'output', step: 'tool_result', tool: 'codes.task.start', agent: 'codes', text: 'Your machine is working on it: https://openvibe.codes/run/tasks/x', at })]);
            await s.db.query('UPDATE tasks SET last_seq = 1 WHERE id = $1', [id]);
            state.asked = [];
            const real = openApprovals.openFor;
            openApprovals.openFor = async () => { throw new Error('connection terminated'); };
            try {
                const back = await t.ctx.engine.resumeInterrupted();
                assert.ok(back.resumed.includes(id), JSON.stringify(back));
                const row = await t.waitFor(id);
                assert.strictEqual(row.state, 'succeeded', `${row.error_code}: ${row.error_detail}`);
                assert.deepStrictEqual(state.asked, [{ task: work, note: undefined }], 'followed under the same key, with nothing added');
            } finally {
                openApprovals.openFor = real;
                t.config.handoffNotes = false;
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
