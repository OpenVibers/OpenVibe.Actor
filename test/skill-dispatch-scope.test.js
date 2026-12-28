'use strict';
/**
 * Plan item 21: only the objects a skill's install still vouches for reach a worker.
 *
 * A sandbox skill's tools are built when a task starts, with the listing's code pins ({ name, media_id, sha256 }) as
 * they were then. The job goes to Run later, often after the person approved it. In between, the skill can be taken
 * off the agent, retired, stopped by a scan, moved to a new version or pinned to other bytes, and the lookup itself
 * can fail. Each case below takes the snapshot first, changes the world, and then calls the tool: nothing may be
 * submitted, and the answer says so. The unchanged case submits exactly the listing's pins and nothing else.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const document = require('../server/skills/document');
const skills = require('../server/skills');
const store = require('../server/skills/store');
const toolModule = require('../server/skills/tools');
const { createSkillRun } = require('../server/skills/run');

const SAME = { 'sec-fetch-site': 'same-origin' };
const MED = 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const OTHER = 'med_01JAB2C3D4E5F6G7H8J9K0MNPR';
const JOB = 'job_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const CODE = "'use strict';\nprocess.stdout.write(JSON.stringify({ ok: true }));\n";
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function sandbox(slug) {
    return document.build({
        slug, name: `Skill ${slug}`, description: 'Use when a title needs a slug.', version: '1.0.0',
        instructions: 'Call the tool with the title.', runs: 'sandbox',
        resources: [{ path: 'slug.js', media_type: 'text/javascript', text: CODE }],
        tools: [{ name: 'slugify', description: 'Make a slug, with no network.', language: 'javascript', entry: 'slug.js', net: 'deny',
            args: { type: 'object', properties: { title: { type: 'string', maxLength: 120 } }, required: ['title'], additionalProperties: false } }],
        requires: { kinds: ['skill.run'] },
    });
}

const media = { async put(text) { return { id: MED, sha256: sha(String(text)) }; } };

(async () => {
    const t = await boot();
    try {
        const alice = t.network.addUser('scope-alice');
        const made = await t.get('/api/v1/agents', { as: alice, json: { name: 'A scoped helper', instructions: 'Help me.' }, headers: SAME });
        assert.strictEqual(made.status, 201, made.text);
        const agentId = made.json().id;
        const owner = `user:${alice.subject}`;

        /** Publish and install one skill; answer its listing id, a Run stand-in and the tool as the task saw it at start. */
        async function snapshot(slug, s = t.ctx.s) {
            const out = await skills.publish(t.ctx.s, { doc: sandbox(slug), publisher: { kind: 'person', subject: alice.subject, name: alice.username }, media });
            assert.strictEqual(out.error, undefined, out.error);
            const res = await t.get(`/api/v1/me/agents/${agentId}/skills`, { as: alice, json: { listing_id: out.listing.id }, headers: SAME });
            assert.strictEqual(res.status, 201, res.text);
            const sent = [];
            const run = { execute: async (job) => { sent.push(job); return { ok: true, job_id: JOB, wall_ms: 5, exit: 0, result: { ok: true, output: { slug: 'x' } } }; } };
            const tools = await toolModule.toolsFor(s, { owner, agentId, run });
            const tool = tools.byAlias.get(toolModule.aliasOf(slug, 'slugify'));
            assert.ok(tool, 'the tool is offered at the start');
            return { id: out.listing.id, sent, tool };
        }
        const call = (tool) => tool.run({ title: 'A title' }, { store: t.ctx.s });
        const refused = (out, sent, words) => {
            assert.strictEqual(out.isError, true, 'the call is an error');
            assert.strictEqual(sent.length, 0, 'nothing was submitted to Run');
            assert.match(JSON.parse(out.text).error, words);
            assert.match(JSON.parse(out.text).error, /nothing ran/);
        };

        await check('unchanged: exactly the listing\'s pins are submitted, nothing else', async () => {
            const { sent, tool } = await snapshot('scope-unchanged');
            const out = await call(tool);
            assert.strictEqual(out.isError, false, out.text);
            assert.strictEqual(sent.length, 1);
            assert.deepStrictEqual(sent[0].code, [{ name: 'slug.js', media_id: MED, sha256: sha(CODE) }]);
            assert.deepStrictEqual(sent[0].input, { title: 'A title' });
        });

        await check('taken off the agent after the task started: nothing is submitted', async () => {
            const { id, sent, tool } = await snapshot('scope-removed');
            await store.remove(t.ctx.s, { owner, agentId, listingId: id });
            refused(await call(tool), sent, /taken off the agent/);
        });

        await check('retired after the task started: nothing is submitted', async () => {
            const { id, sent, tool } = await snapshot('scope-retired');
            await store.retire(t.ctx.s, id);
            refused(await call(tool), sent, /no longer offers it/);
        });

        await check('stopped by a scan after the task started: nothing is submitted', async () => {
            const { id, sent, tool } = await snapshot('scope-scan-failed');
            await store.setScan(t.ctx.s, id, { state: 'failed', findings: [] });
            refused(await call(tool), sent, /a scan found something/);
        });

        await check('a new version after the person was asked about the old one: nothing is submitted', async () => {
            const { id, sent, tool } = await snapshot('scope-new-version');
            const row = await t.ctx.s.db.maybe('SELECT skill_text FROM actor_skill_listings WHERE id = $1', [id]);
            const doc = { ...JSON.parse(row.skill_text), version: '1.0.1' };
            await t.ctx.s.db.query('UPDATE actor_skill_listings SET skill = $2::jsonb, skill_text = $2 WHERE id = $1', [id, JSON.stringify(doc)]);
            refused(await call(tool), sent, /new version/);
        });

        await check('pinned to other bytes after the task started: the old objects are not submitted', async () => {
            const { id, sent, tool } = await snapshot('scope-new-pins');
            await t.ctx.s.db.query('UPDATE actor_skill_listings SET code = $2::jsonb WHERE id = $1', [id, JSON.stringify([{ name: 'slug.js', media_id: OTHER, sha256: sha(`${CODE}//2`) }])]);
            refused(await call(tool), sent, /code changed/);
        });

        await check('the agent is deleted after the task started: its skills send nothing', async () => {
            const other = await t.get('/api/v1/agents', { as: alice, json: { name: 'A doomed helper', instructions: 'Help me.' }, headers: SAME });
            assert.strictEqual(other.status, 201, other.text);
            const doomed = other.json().id;
            const out = await skills.publish(t.ctx.s, { doc: sandbox('scope-agent-gone'), publisher: { kind: 'person', subject: alice.subject, name: alice.username }, media });
            assert.strictEqual(out.error, undefined, out.error);
            const res = await t.get(`/api/v1/me/agents/${doomed}/skills`, { as: alice, json: { listing_id: out.listing.id }, headers: SAME });
            assert.strictEqual(res.status, 201, res.text);
            const sent = [];
            const run = { execute: async (job) => { sent.push(job); return { ok: true, job_id: JOB, wall_ms: 5, exit: 0, result: { ok: true, output: {} } }; } };
            const tool = (await toolModule.toolsFor(t.ctx.s, { owner, agentId: doomed, run })).byAlias.get(toolModule.aliasOf('scope-agent-gone', 'slugify'));
            assert.ok(tool, 'the tool is offered at the start');
            const del = await t.get(`/api/v1/me/agents/${doomed}`, { as: alice, method: 'DELETE', headers: SAME });
            assert.strictEqual(del.status, 204, del.text);
            refused(await call(tool), sent, /taken off the agent/);
        });

        /** The real Run client over a stub Run; `during` happens while its project lookup is still out. */
        function realRun(posts, during) {
            return createSkillRun({
                config: { services: { runUrl: 'https://run.test', linkUrl: 'https://openvibe.link' }, skills: { placementWaitMs: 1000 }, oauth: { clientId: 'actor', clientSecret: 's' }, networkInternalUrl: 'http://network.test' },
                fetchImpl: async (url, init) => {
                    if (init.method === 'POST') posts.push(url);
                    return new Response(JSON.stringify({ id: JOB, state: 'succeeded', result: { ok: true, output: {} } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
                },
                tokens: { authHeaders: async () => ({ Authorization: 'Bearer actor-token' }), invalidate() {} },
                projects: { forSubject: async () => { await during(); return [{ project_id: PRJ, role: 'owner', archived: false }]; } },
                pollMs: 1,
            });
        }

        await check('nothing changed while Run\'s project lookup was out: the job is posted once', async () => {
            const posts = [];
            const real = realRun(posts, async () => {});
            const out = await skills.publish(t.ctx.s, { doc: sandbox('scope-slow-same'), publisher: { kind: 'person', subject: alice.subject, name: alice.username }, media });
            const res = await t.get(`/api/v1/me/agents/${agentId}/skills`, { as: alice, json: { listing_id: out.listing.id }, headers: SAME });
            assert.strictEqual(res.status, 201, res.text);
            const tool = (await toolModule.toolsFor(t.ctx.s, { owner, agentId, run: real })).byAlias.get(toolModule.aliasOf('scope-slow-same', 'slugify'));
            const answer = await call(tool);
            assert.strictEqual(answer.isError, false, answer.text);
            assert.deepStrictEqual(posts, ['https://run.test/api/v1/jobs']);
        });

        await check('retired while Run\'s project lookup is slow: the job is not posted', async () => {
            let id = null;
            const posts = [];
            // The lookup answers only after the listing was retired: the world changed while Actor waited on it.
            const real = realRun(posts, () => store.retire(t.ctx.s, id));
            const out = await skills.publish(t.ctx.s, { doc: sandbox('scope-slow-upstream'), publisher: { kind: 'person', subject: alice.subject, name: alice.username }, media });
            id = out.listing.id;
            const res = await t.get(`/api/v1/me/agents/${agentId}/skills`, { as: alice, json: { listing_id: id }, headers: SAME });
            assert.strictEqual(res.status, 201, res.text);
            const tool = (await toolModule.toolsFor(t.ctx.s, { owner, agentId, run: real })).byAlias.get(toolModule.aliasOf('scope-slow-upstream', 'slugify'));
            const answer = await call(tool);
            assert.deepStrictEqual(posts, [], 'no job was posted to Run');
            assert.strictEqual(answer.isError, true);
            assert.match(JSON.parse(answer.text).error, /no longer offers it.*nothing ran/);
        });

        await check('the check itself fails: that is a refusal, never a pass', async () => {
            let broken = false;
            const real = t.ctx.s.db;
            const s = { ...t.ctx.s, db: { ...real, many: (...a) => real.many(...a), query: (...a) => real.query(...a),
                maybe: (...a) => { if (broken) return Promise.reject(new Error('database gone')); return real.maybe(...a); } } };
            const { sent, tool } = await snapshot('scope-lookup-fails', s);
            broken = true;
            refused(await call(tool), sent, /could not check/);
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
