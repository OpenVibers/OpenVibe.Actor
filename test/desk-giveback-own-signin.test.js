'use strict';
// DESK-01: giving a Run desk back to the agent is the person's own act. It reaches Run with the person's own sign-in
// (their Network user token), never through Actor's svc:actor token, so Run's RUN_SESSION_GRANT_OWNER_ONLY can refuse
// every grant a service makes. Without the person's token nothing is sent; a refused or expired grant is never a give back.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const driving = require('../server/agents/driving');
const { createComputers } = require('../server/agents/computers');
const { createPageData } = require('../server/day/page-data');
const http = require('http');
const { hashPassword } = require('../server/auth/local');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const SESSION = 'ses_01JZ0000000000000000000000';
const AI = { kind: 'ai', subject: 'svc:actor' };
const config = { services: { botUrl: 'http://bot.test', runUrl: 'http://run.test' }, oauth: { clientId: 'actor', clientSecret: '' }, networkInternalUrl: 'http://net.test' };
const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc-token' }) };
const subjectOf = (jwt) => { try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')).subject_id || null; } catch { return null; } };

/**
 * A Run with RUN_SESSION_GRANT_OWNER_ONLY on: /control/grant takes only the session person's own user token (no
 * X-OV-Subject); a service token gets 403 run.session.owner_only, an expired user token 401. Each call is recorded.
 */
function ownerOnlyRun(owner) {
    const run = { holder: { kind: 'person', subject: owner }, calls: [], expired: false, down: false };
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    run.fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const auth = String((init.headers || {}).Authorization || '');
        const call = { method: init.method || 'GET', path: u.pathname, auth, subject: (init.headers || {})['X-OV-Subject'] || null, body: init.body ? JSON.parse(init.body) : null };
        run.calls.push(call);
        if (run.down) throw new Error('connect ECONNREFUSED');
        if (u.pathname !== `/api/v1/sessions/${SESSION}/control/grant`) return reply(200, { lease: { holder: run.holder } });
        if (auth === 'Bearer svc-token') return reply(403, { code: 'run.session.owner_only', detail: 'Only the desk’s owner, signed in, can hand over its control.' });
        if (run.expired) return reply(401, { code: 'token.invalid' });
        if (call.subject || subjectOf(auth.slice(7)) !== owner) return reply(404, { code: 'run.session.not_found' });
        run.holder = call.body.holder;
        return reply(200, { lease: { holder: run.holder, by: { kind: 'person', subject: owner } } });
    };
    return run;
}
const grants = (run) => run.calls.filter((c) => c.path.endsWith('/control/grant'));

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    const kimToken = t.network.userToken(kim);
    try {
        await check('personSession back sends the person\'s own token, without X-OV-Subject or the service token', async () => {
            const run = ownerOnlyRun(kim.subject);
            const pcs = createComputers({ config, tokens, fetchImpl: run.fetchImpl });
            const out = await pcs.personSession(kim.subject, SESSION, 'back', {}, { token: kimToken });
            assert.deepStrictEqual(out.lease.holder, AI);
            const [g] = grants(run);
            assert.deepStrictEqual([g.auth, g.subject, g.body], [`Bearer ${kimToken}`, null, { holder: AI }]);
            assert.ok(!run.calls.some((c) => c.auth === 'Bearer svc-token'), 'the service token is never used to give back');
        });

        await check('without the person\'s token the give back is refused and nothing reaches Run', async () => {
            const run = ownerOnlyRun(kim.subject);
            const pcs = createComputers({ config, tokens, fetchImpl: run.fetchImpl });
            for (const token of [null, '', undefined]) {
                await assert.rejects(pcs.personSession(kim.subject, SESSION, 'back', {}, { token }), (err) => err.status === 401);
            }
            await assert.rejects(pcs.personSession(kim.subject, SESSION, 'back'), (err) => err.status === 401);
            assert.strictEqual(run.calls.length, 0);
            assert.deepStrictEqual(run.holder, { kind: 'person', subject: kim.subject }, 'the person keeps the desk');
        });

        await check('an expired token, another person\'s token, or Run not answering is a failure, never a give back', async () => {
            const run = ownerOnlyRun(kim.subject);
            const pcs = createComputers({ config, tokens, fetchImpl: run.fetchImpl });
            run.expired = true;
            await assert.rejects(pcs.personSession(kim.subject, SESSION, 'back', {}, { token: kimToken }), (err) => err.status === 401);
            run.expired = false;
            await assert.rejects(pcs.personSession(kim.subject, SESSION, 'back', {}, { token: t.network.userToken(bo) }), (err) => err.status === 404);
            run.down = true;
            await assert.rejects(pcs.personSession(kim.subject, SESSION, 'back', {}, { token: kimToken }), (err) => err.status === 502);
            assert.deepStrictEqual(run.holder, { kind: 'person', subject: kim.subject });
        });

        await check('the day page\'s give back (/me/actor/computer/back) goes to Run as the person', async () => {
            const run = ownerOnlyRun(kim.subject);
            const pcs = createComputers({ config, tokens, fetchImpl: run.fetchImpl });
            // The screen is the one main's checked lookup confirms (an open sign-in Ask's, Run says it runs for this task).
            // The day's session lookup reads the clock (s.iso) to keep only Asks whose wait is armed and still in time.
            const ctx = { s: { iso: () => new Date().toISOString(), db: { many: async () => [{ session_id: SESSION, open: true }], maybe: async () => null } }, computers: pcs };
            const day = createPageData(ctx, { ensure: async () => ({ enabled: true, active_task: 'tsk_01JZ0000000000000000000000' }), liveScreen: async (owner, id) => id === SESSION });
            await assert.rejects(day.computerCall(`user:${kim.subject}`, 'back', {}), (err) => err.status === 401);
            assert.strictEqual(grants(run).length, 0);
            const out = await day.computerCall(`user:${kim.subject}`, 'back', {}, { token: kimToken });
            assert.deepStrictEqual(out.lease.holder, AI);
            assert.strictEqual(grants(run)[0].auth, `Bearer ${kimToken}`);
        });

        await check('the day route passes the person\'s own sign-in, and a Dock token never stands in for it', async () => {
            const seen = [];
            const original = t.ctx.day.computerCall;
            t.ctx.day.computerCall = async (owner, action, body, opts) => { seen.push([owner, action, opts && opts.token]); return { ok: true }; };
            try {
                const mine = await t.get('/api/v1/me/actor/computer/back', { as: kim, json: {}, headers: SAME });
                assert.strictEqual(mine.status, 200, mine.text);
                assert.deepStrictEqual(seen.at(-1).slice(0, 2), [`user:${kim.subject}`, 'back']);
                assert.strictEqual(subjectOf(seen.at(-1)[2]), kim.subject, 'the person\'s own Network token');
                const dock = await t.get('/api/v1/me/actor/computer/back', { bearer: t.network.dockToken(kim, 'actor.me.write'), json: {}, headers: SAME });
                assert.strictEqual(dock.status, 200, dock.text);
                assert.strictEqual(seen.at(-1)[2], null, 'a Dock token is not a sign-in Run accepts');
            } finally { t.ctx.day.computerCall = original; }
        });

        await check('Give it back on a task\'s Run desk reaches Run with the person\'s sign-in; without it the person keeps driving', async () => {
            const run = ownerOnlyRun(kim.subject);
            const pcs = createComputers({ config, tokens, fetchImpl: run.fetchImpl });
            const original = t.ctx.computers.personSession;
            t.ctx.computers.personSession = pcs.personSession;
            try {
                const s = t.ctx.s;
                const id = s.newId('tsk');
                await store.insertTask(s, { id, requester: `user:${kim.subject}`, task: 'Book a train', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
                await store.updateTask(s, id, { state: 'running' });
                const computer = { session_id: SESSION, machine: 'an OpenVibe desk host', where: 'network' };
                await store.appendEvent(s, id, { kind: 'output', at: s.iso(), step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ machine: `run:${SESSION}`, running: true, kind: 'browser', computer }), computer });
                driving.take(id, s.now());
                const hand = `/api/v1/tasks/${id}/desks/${encodeURIComponent(`run:${SESSION}`)}/hand-back`;

                run.expired = true;
                const stale = await t.get(hand, { as: kim, json: {}, headers: SAME });
                assert.deepStrictEqual([stale.status, stale.json().code], [401, 'actor.task.sign_in'], stale.text);
                assert.ok(driving.is(id), 'a refused give back leaves the person driving');
                run.expired = false;

                const back = await t.get(hand, { as: kim, json: {}, headers: SAME });
                assert.strictEqual(back.status, 200, back.text);
                assert.ok(!driving.is(id));
                const g = grants(run).at(-1);
                assert.deepStrictEqual([subjectOf(g.auth.slice(7)), g.subject, g.body], [kim.subject, null, { holder: AI }]);
                assert.deepStrictEqual(run.holder, AI, 'Run took the give back from the person');
                assert.ok(!grants(run).some((c) => c.auth === 'Bearer svc-token'), 'no grant went through the service token');

                const before = run.calls.length;
                driving.take(id, s.now());
                const twin = await t.get(`/api/v1/tasks/${id}/giveback`, { as: kim, method: 'POST', headers: SAME });
                assert.strictEqual(twin.status, 200, twin.text);
                assert.strictEqual(subjectOf(grants(run).at(-1).auth.slice(7)), kim.subject, 'the older giveback route too');
                assert.strictEqual(run.calls.length, before + 1);
            } finally { t.ctx.computers.personSession = original; }
        });

        await check('a self-hosted Actor never sends its owner token to Run as a sign-in', async () => {
            // ACTOR_OWNER_TOKEN is a self-hosted Actor's own API secret, not a Network sign-in: a give back made with it
            // is refused here (401) and nothing reaches Run, on the task's desk, on /you and on a sign-in Ask.
            const OWNER = 'usr_01JZ0000000000000000000SH1';
            const OWNER_TOKEN = `act_${'t'.repeat(43)}`;
            const seen = [];
            const run = http.createServer((req, res) => { seen.push({ path: req.url, auth: String(req.headers.authorization || '') }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ lease: { holder: AI } })); });
            await new Promise((r) => run.listen(0, '127.0.0.1', r));
            const own = await boot({ env: { ACTOR_SELF_HOSTED: '1', ACTOR_OWNER_NAME: 'kai', ACTOR_OWNER_SUBJECT: OWNER, ACTOR_OWNER_PASSWORD_HASH: hashPassword('correct-horse-battery-staple'), ACTOR_OWNER_TOKEN: OWNER_TOKEN, ACTOR_SESSION_SECRET: 's'.repeat(43), ACTOR_RUN_URL: `http://127.0.0.1:${run.address().port}` } });
            try {
                assert.ok(own.ctx.computers.sessionsOn, 'this Actor reaches a Run');
                const s = own.ctx.s;
                const id = s.newId('tsk');
                await store.insertTask(s, { id, requester: `user:${OWNER}`, task: 'Book a train', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
                await store.updateTask(s, id, { state: 'running' });
                const computer = { session_id: SESSION, machine: 'an OpenVibe desk host', where: 'network' };
                await store.appendEvent(s, id, { kind: 'output', at: s.iso(), step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ machine: `run:${SESSION}`, running: true, kind: 'browser', computer }), computer });
                driving.take(id, s.now());
                const back = await own.get(`/api/v1/tasks/${id}/giveback`, { bearer: OWNER_TOKEN, method: 'POST', headers: { accept: 'application/json' } });
                assert.deepStrictEqual([back.status, back.json().code], [401, 'actor.task.sign_in'], back.text);
                assert.ok(driving.is(id), 'the owner keeps the desk');

                const passed = [];
                const { computerCall, answer } = own.ctx.day;
                own.ctx.day.computerCall = async (owner, action, body, opts) => { passed.push(opts && opts.token); return { ok: true }; };
                own.ctx.day.answer = async (owner, askId, body, decline, opts) => { passed.push(opts && opts.signIn); return { ok: true }; };
                try {
                    assert.strictEqual((await own.get('/api/v1/me/actor/computer/back', { bearer: OWNER_TOKEN, json: {} })).status, 200);
                    assert.strictEqual((await own.get('/api/v1/me/actor/asks/ask_01JZ0000000000000000000000/answer', { bearer: OWNER_TOKEN, json: { text: 'Done' } })).status, 200);
                } finally { Object.assign(own.ctx.day, { computerCall, answer }); }
                assert.deepStrictEqual(passed, [null, null], 'no sign-in is passed on from the owner token');
                assert.ok(!seen.some((c) => c.auth.includes(OWNER_TOKEN)), 'the owner token never reached Run');
                assert.ok(!seen.some((c) => c.path.endsWith('/control/grant')), 'no give back was sent');
            } finally {
                await own.close();
                await new Promise((r) => run.close(r));
            }
        });
    } finally {
        await done(t);
    }
})();
