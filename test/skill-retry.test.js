'use strict';
/**
 * Retrying a skill run (plan 127, Dock v2): a skill run's words are the skill's instructions as they were, so Retry
 * starts it again only while the catalogue still offers that skill, at the version the run was pinned to, to its
 * owner. The retry route, the Dock's item (GET /api/v1/actions, which Network shows), the conversation's Try again
 * and the task page's Try again in Best mode make the same decision. Owner-only: another person, or Network acting for another person, gets 404;
 * Network acting for the owner starts a run recorded as Network's. A catalogue that cannot be read offers no Retry.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids, serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const skills = require('../server/skills');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    // Checkpoints on, so a fork from a saved step (the durable runs' twin of Try again) can be tried too.
    // Desk pick-up on too (plan 129): Resume and Fork of a stopped desk run are one more way to start its words again.
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_DESK_PICKUP: '1' } });
    try {
        const alice = t.network.addUser('retry-alice');
        const bob = t.network.addUser('retry-bob');
        const db = t.ctx.s.db;
        const token = (cap) => {
            const now = Math.floor(Date.now() / 1000);
            return serviceAuth.signServiceToken({ iss: t.network.url, sub: 'svc:network', actor_type: 'service', aud: ['openvibe.actor'], cap, iat: now, exp: now + 300, jti: crypto.randomUUID() }, t.network.privatePem);
        };
        const reader = token(['actor.actions.read']);
        const network = token(['actor.task.create']);

        const listing = (await skills.get(t.ctx.s, 'research-brief')).skill;
        const listingRow = await db.maybe('SELECT id, skill, skill_text FROM actor_skill_listings WHERE slug = $1', ['research-brief']);
        // A failed skill run, as POST /runs writes it: the first line pins slug@version, the instructions follow.
        async function failedRun(requester = `user:${alice.subject}`, { slug = listing.slug, code = 'actor.agents.exhausted', detail = 'No agent finished this task.' } = {}) {
            const id = ids.newId('task');
            const text = `Use the skill “${listing.name}” (${listing.slug}@${listing.version}) for this request.\n\n${listing.instructions}\n\nPerson's input: {"title":"Trams"}\n\nAsk the person for missing details before acting. Keep the result for their review.`;
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, error_code, error_detail, created_at, finished_at, skill_slug, skill_name, skill_subject_title)
                VALUES ($1, $2, $3, 'cheapest', 0.001, 1, 'failed', $7, $8, $4, $4, $5, $6, 'Trams')`,
            [id, requester, text, new Date().toISOString(), slug, slug ? listing.name : null, code, detail]);
            return id;
        }
        const retry = (id, o = {}) => t.get(`/api/v1/tasks/${id}/retry`, { as: alice, json: {}, headers: SAME, ...o });
        const dockActions = async (id) => {
            const res = await t.get(`/api/v1/actions?subject=${alice.subject}`, { bearer: reader });
            assert.strictEqual(res.status, 200, res.text);
            const item = res.json().items.find((i) => i.id === id);
            assert.ok(item, 'the run is in the Dock');
            return item;
        };
        const taskPage = async (id) => {
            const res = await t.get(`/tasks/${id}?view=details`, { as: alice });
            assert.strictEqual(res.status, 200, res.text);
            return res.text;
        };
        const count = async () => Number((await db.maybe('SELECT count(*) AS n FROM tasks WHERE requester = $1', [`user:${alice.subject}`])).n);
        const setCurator = (state) => db.query('UPDATE actor_skill_listings SET curator_state = $1 WHERE id = $2', [state, listingRow.id]);
        const setVersion = async (version) => {
            const bump = (v) => (v == null ? v : JSON.stringify({ ...(typeof v === 'string' ? JSON.parse(v) : v), version }));
            await db.query('UPDATE actor_skill_listings SET skill = $1::jsonb, skill_text = $2 WHERE id = $3', [bump(listingRow.skill), bump(listingRow.skill_text), listingRow.id]);
        };

        await check('an offered skill at its pinned version: the Dock, the conversation and the route all offer it again', async () => {
            const id = await failedRun();
            assert.deepStrictEqual((await dockActions(id)).actions, ['open', 'retry']);
            const page = await t.get(`/chat/${id}`, { as: alice });
            assert.strictEqual(page.status, 200, page.text);
            assert.ok(page.text.includes('ct-retry'), 'the conversation has Try again');
            assert.ok((await taskPage(id)).includes('Try again in Best mode'), 'the task page has Try again');
            const res = await retry(id);
            assert.strictEqual(res.status, 201, res.text);
            const next = await db.maybe('SELECT skill_slug, skill_subject_title, requester, via FROM tasks WHERE id = $1', [res.json().run.id]);
            assert.deepStrictEqual([next.skill_slug, next.skill_subject_title, next.requester, next.via], ['research-brief', 'Trams', `user:${alice.subject}`, null]);
            await t.waitFor(res.json().run.id);
        });

        await check('owner only: another person and Network for another person get 404; Network for the owner is recorded as Network', async () => {
            const id = await failedRun();
            assert.strictEqual((await retry(id, { as: bob })).status, 404, 'another person');
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/retry`, { bearer: network, method: 'POST', json: {}, headers: { 'X-OV-Subject': bob.subject } })).status, 404, 'Network acting for another person');
            const res = await t.get(`/api/v1/tasks/${id}/retry`, { bearer: network, method: 'POST', json: {}, headers: { 'X-OV-Subject': alice.subject } });
            assert.strictEqual(res.status, 201, res.text);
            const next = await db.maybe('SELECT requester, via, skill_slug FROM tasks WHERE id = $1', [res.json().run.id]);
            assert.deepStrictEqual([next.requester, next.via, next.skill_slug], [`user:${alice.subject}`, 'service:network', 'research-brief']);
            await t.waitFor(res.json().run.id);
        });

        await check('a skill taken out of the catalogue after the run never runs again from its old copy', async () => {
            const id = await failedRun();
            await setCurator('archived');
            try {
                const before = await count();
                const res = await retry(id);
                assert.deepStrictEqual([res.status, res.json().code], [409, 'actor.skill.not_runnable'], res.text);
                assert.ok(/not offered any more/.test(res.json().detail), 'plain words the Dock shows');
                const viaNetwork = await t.get(`/api/v1/tasks/${id}/retry`, { bearer: network, method: 'POST', json: {}, headers: { 'X-OV-Subject': alice.subject } });
                assert.strictEqual(viaNetwork.status, 409, 'the Dock\'s Retry through Network is refused too');
                assert.strictEqual(await count(), before, 'no task was made');
                const item = await dockActions(id);
                assert.deepStrictEqual(item.actions, ['open'], 'the Dock offers no Retry');
                assert.strictEqual(item.run_error.next, 'Open the task to review it.');
                const page = await t.get(`/chat/${id}`, { as: alice });
                assert.ok(!page.text.includes('ct-retry'), 'the conversation offers no Try again');
                assert.ok(page.text.includes('not offered any more'), 'and says why');
                const details = await taskPage(id);
                assert.ok(!details.includes('Try again in Best mode') && details.includes('not offered any more'), 'the task page neither');
            } finally {
                await setCurator('active');
            }
        });

        await check('a skill changed since the run is not re-run at its old version', async () => {
            const id = await failedRun();
            await setVersion('9.9.9');
            try {
                const res = await retry(id);
                assert.deepStrictEqual([res.status, res.json().code], [409, 'actor.skill.not_runnable'], res.text);
                assert.ok(/changed since this run/.test(res.json().detail));
                assert.deepStrictEqual((await dockActions(id)).actions, ['open']);
            } finally {
                await setVersion(listing.version);
            }
            assert.deepStrictEqual((await dockActions(id)).actions, ['open', 'retry'], 'back at its version, it is offered again');
        });

        // Main's code map (#901) gives a run a restart stopped its own state, with "Retry the task." and a retry action;
        // for a skill since taken out of the catalogue neither may stand, as the route refuses that retry.
        await check('a skill run a restart stopped, on a skill since archived: the Dock\'s next step and action do not say retry', async () => {
            const id = await failedRun(undefined, { code: 'actor.task.interrupted', detail: 'Actor restarted while this task was running.' });
            const offered = await dockActions(id);
            assert.deepStrictEqual([offered.state, offered.actions, offered.run_error.code, offered.run_error.action], ['interrupted', ['open', 'retry'], 'run.interrupted', 'retry'], 'while offered, main\'s retry stands');
            await setCurator('archived');
            try {
                const item = await dockActions(id);
                assert.strictEqual(item.state, 'interrupted', 'still its own state');
                assert.strictEqual(item.summary, 'Actor restarted while this task was running.', 'with Actor\'s reason');
                assert.deepStrictEqual(item.actions, ['open'], 'no Retry');
                assert.deepStrictEqual([item.run_error.code, item.run_error.action, item.run_error.next], ['run.interrupted', 'open', 'Open the task to review it.']);
                assert.strictEqual((await retry(id)).status, 409, 'and the route refuses it');
            } finally {
                await setCurator('active');
            }
        });

        // Main's rule for a stop after an action that may have happened (plan AW-06) asks the person to say they checked
        // it before a retry; that checked retry is still a retry of the skill's old words, so the catalogue decides too.
        await check('a stop after an unsure action, on a skill since archived, offers no checked retry either', async () => {
            const id = await failedRun(`user:${alice.subject}`, { code: 'actor.acting.unresolved', detail: 'Actor stopped inside an action.' });
            const offered = await taskPage(id);
            assert.ok(offered.includes('retry-check'), 'while it is offered, the task page asks the person to check first');
            assert.strictEqual((await retry(id)).json().code, 'actor.task.check_first', 'the route asks for the check first');
            await setCurator('archived');
            try {
                const before = await count();
                const res = await retry(id, { json: { checked: true } });
                assert.deepStrictEqual([res.status, res.json().code], [409, 'actor.skill.not_runnable'], res.text);
                assert.strictEqual(await count(), before, 'no task was made');
                const item = await dockActions(id);
                assert.deepStrictEqual(item.actions, ['open'], 'the Dock offers no Retry');
                assert.strictEqual(item.run_error.next, 'Open the task and check what its last action did before you try again.', 'the unsure stop keeps its words');
                const details = await taskPage(id);
                assert.ok(!details.includes('retry-check') && !details.includes('Try again in Best mode'), 'the task page offers no checked retry');
                assert.ok(details.includes('not offered any more'), 'and says why');
                const page = await t.get(`/chat/${id}`, { as: alice });
                assert.ok(!page.text.includes('ct-retry'), 'the conversation offers no Try again');
            } finally {
                await setCurator('active');
            }
        });

        // The twins of the retry route. Each starts the run's old words as a new task, so each asks the catalogue again
        // at the moment it starts, not only when its page was drawn.
        await check('a Try again form drawn while the skill was offered, sent after it was archived, starts nothing', async () => {
            const id = await failedRun();
            const chat = await t.get(`/chat/${id}`, { as: alice });
            const details = await taskPage(id);
            assert.ok(chat.text.includes('ct-retry') && details.includes('Try again in Best mode'), 'both pages offer Try again while it is offered');
            const text = (await db.maybe('SELECT task FROM tasks WHERE id = $1', [id])).task;
            await setCurator('archived');
            try {
                const before = await count();
                const fromChat = await t.get('/chat', { as: alice, form: { task: text, mode: 'best' }, headers: SAME });
                assert.ok(fromChat.status >= 400 && fromChat.status < 500, `the conversation's Try again is refused (${fromChat.status})`);
                assert.ok(fromChat.text.includes('not offered any more'), 'and says why');
                const fromPage = await t.get('/tasks', { as: alice, form: { task: text, mode: 'best' }, headers: SAME });
                assert.ok(fromPage.status >= 400 && fromPage.status < 500, `the task page's Try again is refused (${fromPage.status})`);
                assert.ok(fromPage.text.includes('not offered any more'), 'and says why');
                const viaApi = await t.get('/api/v1/tasks', { as: alice, json: { task: text, mode: 'best' }, headers: SAME });
                assert.deepStrictEqual([viaApi.status, viaApi.json().code], [409, 'actor.skill.not_runnable'], viaApi.text);
                assert.strictEqual(await count(), before, 'no task was made');
            } finally {
                await setCurator('active');
            }
        });

        await check('a copy of a skill run that lost its skill mark (made by Try again) is still checked on Retry and in the Dock', async () => {
            const id = await failedRun(`user:${alice.subject}`, { slug: null });
            await setCurator('archived');
            try {
                const before = await count();
                const res = await retry(id);
                assert.deepStrictEqual([res.status, res.json().code], [409, 'actor.skill.not_runnable'], res.text);
                assert.strictEqual(await count(), before, 'no task was made');
                assert.deepStrictEqual((await dockActions(id)).actions, ['open'], 'the Dock offers no Retry');
                const page = await t.get(`/chat/${id}`, { as: alice });
                assert.ok(!page.text.includes('ct-retry'), 'the conversation offers no Try again');
                assert.ok(!(await taskPage(id)).includes('Try again in Best mode'), 'the task page neither');
            } finally {
                await setCurator('active');
            }
            const res = await retry(id);
            assert.strictEqual(res.status, 201, `offered again, it may run again: ${res.text}`);
            await t.waitFor(res.json().run.id);
        });

        await check('a fork from a saved step of a skill run that was archived starts nothing', async () => {
            const id = await failedRun();
            await t.ctx.checkpoints.save({ taskId: id, step: 1, state: { v: 1 } });
            await setCurator('archived');
            try {
                const before = await count();
                const res = await t.get(`/tasks/${id}/fork`, { as: alice, form: { step: '1', change: 'instruction', instruction: 'Keep it short.' }, headers: SAME });
                assert.strictEqual(res.status, 303, res.text);
                assert.ok(String(res.headers.get('location')).startsWith(`/tasks/${id}/fork?step=1&error=`), `sent back to the dialog (${res.headers.get('location')})`);
                assert.strictEqual(await count(), before, 'no task was made');
                const dialog = await t.get(String(res.headers.get('location')), { as: alice });
                assert.ok(dialog.text.includes('not offered any more'), 'the dialog says why');
            } finally {
                await setCurator('active');
            }
        });

        await check('a desk skill run picked up after its skill was archived: no Pick up card, and its Resume starts nothing', async () => {
            const id = await failedRun(undefined, { code: 'actor.task.interrupted', detail: 'Actor restarted.' });
            await store.appendEvent(t.ctx.s, id, { kind: 'output', step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ watch: 'https://openvibe.link/machines/dev_01JZ0000000000000000000AAA/screen?desk=desk-a', running: true, kind: 'browser' }) });
            await t.ctx.checkpoints.save({ taskId: id, step: 1, state: { v: 1, allow: ['computer_desk', 'computer_screen', 'computer_input'] } });
            assert.ok((await taskPage(id)).includes('Pick up this desk run'), 'offered while the skill is offered');
            await setCurator('archived');
            try {
                const page = await taskPage(id);
                assert.ok(!page.includes('Pick up this desk run'), 'no Pick up card for an archived skill');
                assert.ok(page.includes('not offered any more'), 'the page says why');
                const before = await count();
                const res = await t.get(`/tasks/${id}/pick-up`, { as: alice, form: { do: 'resume', placement: 'browser', key: 'k'.repeat(16) }, headers: SAME });
                assert.strictEqual(res.status, 303, res.text);
                assert.ok(String(res.headers.get('location')).startsWith(`/tasks/${id}?view=details&pickup=actor.skill.not_runnable`), `sent back to the task (${res.headers.get('location')})`);
                assert.strictEqual(await count(), before, 'no task was made');
            } finally {
                await setCurator('active');
            }
        });

        await check('a catalogue that cannot be read starts no copy of a skill run from the pages or the API', async () => {
            const id = await failedRun();
            const text = (await db.maybe('SELECT task FROM tasks WHERE id = $1', [id])).task;
            const real = skills.rerunnable;
            skills.rerunnable = async () => { throw new Error('catalogue down'); };
            try {
                const before = await count();
                const viaApi = await t.get('/api/v1/tasks', { as: alice, json: { task: text, mode: 'best' }, headers: SAME });
                assert.strictEqual(viaApi.status, 503, viaApi.text);
                const fromChat = await t.get('/chat', { as: alice, form: { task: text, mode: 'best' }, headers: SAME });
                assert.strictEqual(fromChat.status, 503, 'the conversation says it cannot start now');
                assert.strictEqual(await count(), before, 'no task was made');
                const plain = await t.get('/api/v1/tasks', { as: alice, json: { task: 'What is two plus two?', mode: 'cheapest' }, headers: SAME });
                assert.strictEqual(plain.status, 201, `a task that is not a skill run never asks the catalogue: ${plain.text}`);
                await t.waitFor(plain.json().id);
            } finally {
                skills.rerunnable = real;
            }
        });

        await check('the pin is read off the words whatever the skill\'s name holds, and only off a skill run\'s words', () => {
            assert.deepStrictEqual(skills.pinOf('Use the skill “Two\nlines” (a-b@2.0.0) for this request.\n\nWords'), { slug: 'a-b', version: '2.0.0' });
            assert.deepStrictEqual(skills.pinOf('Use the skill “A (x@9.9.9) for this request.” (research-brief@1.0.0) for this request.\n\nWords'), { slug: 'research-brief', version: '1.0.0' });
            assert.strictEqual(skills.pinOf('What is two plus two?'), null);
            assert.strictEqual(skills.pinOf('Please: Use the skill “A” (a@1.0.0) for this request.'), null);
        });

        await check('a catalogue that cannot be read is not read as offered', async () => {
            const id = await failedRun();
            const real = skills.rerunnable;
            skills.rerunnable = async () => { throw new Error('catalogue down'); };
            try {
                const before = await count();
                const res = await retry(id);
                assert.ok(res.status >= 500, `the retry fails (${res.status})`);
                assert.strictEqual(await count(), before, 'no task was made');
                assert.deepStrictEqual((await dockActions(id)).actions, ['open']);
                const page = await t.get(`/chat/${id}`, { as: alice });
                assert.ok(!page.text.includes('ct-retry'), 'no Try again');
                assert.ok(!(await taskPage(id)).includes('Try again in Best mode'), 'no Try again on the task page');
            } finally {
                skills.rerunnable = real;
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
