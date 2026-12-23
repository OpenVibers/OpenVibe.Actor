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
const skills = require('../server/skills');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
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
        async function failedRun(requester = `user:${alice.subject}`) {
            const id = ids.newId('task');
            const text = `Use the skill “${listing.name}” (${listing.slug}@${listing.version}) for this request.\n\n${listing.instructions}\n\nPerson's input: {"title":"Trams"}\n\nAsk the person for missing details before acting. Keep the result for their review.`;
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, error_code, error_detail, created_at, finished_at, skill_slug, skill_name, skill_subject_title)
                VALUES ($1, $2, $3, 'cheapest', 0.001, 1, 'failed', 'actor.agents.exhausted', 'No agent finished this task.', $4, $4, $5, $6, 'Trams')`,
            [id, requester, text, new Date().toISOString(), listing.slug, listing.name]);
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
