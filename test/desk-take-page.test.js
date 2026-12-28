'use strict';
// Take this page (plan 129, "hand a tab or file to the person"): the page open on the agent's Link desk moves into the
// person's own browser, and the run is told to leave it. Off by default; read fresh from the desk; one steer per page
// however often it is pressed; a failed read, a key in the address, an ended task or a run that cannot hear it hands
// nothing over.
const assert = require('assert');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const SAME = { 'sec-fetch-site': 'same-origin' };
const MACHINE = 'dev_01JZ0000000000000000000000';
const SESSION = 'ses_01JZ0000000000000000000000';
const DESK = `link:${MACHINE}:desk-trains`;
const PAGE = 'https://example.com/trains?from=lisbon&to=porto';

async function fixture(env) {
    const calls = [];
    const page = { now: async () => ({ url: PAGE, title: 'Trains to Porto' }) };
    const computers = {
        async screen() { return { error: 'not used' }; },
        async deskStream() { return { error: 'not used' }; },
        async browser(subject, machine, args) { calls.push(['browser', subject, machine, args]); return page.now(subject, machine, args); },
    };
    const t = await boot({ bot: { computers }, env });
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    const s = t.ctx.s;
    const steers = [];
    const told = { answer: { ok: true } };
    t.ctx.engine.steer = async (id, text) => { steers.push([id, text]); return typeof told.answer === 'function' ? told.answer() : told.answer; };
    const make = async (state = 'running', run = false) => {
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: `user:${kim.subject}`, task: 'Find the cheapest train to Porto', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
        await store.updateTask(s, id, { state });
        const desk = run
            ? { step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ machine: `run:${SESSION}`, running: true, kind: 'browser', computer: { session_id: SESSION, machine: 'an OpenVibe desk host', where: 'network' } }), computer: { session_id: SESSION, machine: 'an OpenVibe desk host', where: 'network' } }
            : { step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ watch: `https://openvibe.link/machines/${MACHINE}/screen?desk=desk-trains`, running: true, kind: 'browser' }) };
        await store.appendEvent(s, id, { kind: 'output', at: s.iso(), ...desk });
        return id;
    };
    const take = (id, as = kim, desk = DESK) => t.get(`/api/v1/tasks/${id}/desks/${encodeURIComponent(desk)}/take-page`, { as, method: 'POST', headers: SAME });
    return { t, kim, bo, s, calls, page, steers, told, make, take };
}

(async () => {
    const off = await fixture({});
    try {
        await check('off by default: the desk offers no Take this page, and the route is not there', async () => {
            const id = await off.make();
            const view = await off.t.get(`/api/v1/tasks/${id}/desks`, { as: off.kim });
            assert.strictEqual(view.status, 200, view.text);
            assert.strictEqual(view.json().desks[0].take_page, false);
            assert.strictEqual((await off.take(id)).status, 404);
            assert.deepStrictEqual(off.calls, [], 'the desk was not read');
            assert.deepStrictEqual(off.steers, []);
        });
    } finally { await off.t.close(); }

    const on = await fixture({ ACTOR_DESK_HAND_TAB: '1' });
    const { t, kim, bo, s, calls, page, steers, told, make, take } = on;
    try {
        await check('the page read fresh from the desk goes to the person, and the run is told once to leave it', async () => {
            const id = await make();
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/desks`, { as: kim })).json().desks[0].take_page, true);
            const r = await take(id);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json(), { handed: true, url: PAGE, title: 'Trains to Porto', again: false });
            assert.deepStrictEqual(calls.at(-1), ['browser', kim.subject, MACHINE, { action: 'read', desk: 'desk-trains' }]);
            assert.strictEqual(steers.length, 1);
            assert.strictEqual(steers[0][0], id);
            assert.match(steers[0][1], /^I took the page https:\/\/example\.com\/trains\?from=lisbon&to=porto into my own browser\. Leave that page to me/);
        });

        await check('twice at once and once more later: one steer, the same page each time', async () => {
            const id = await make();
            steers.length = 0;
            let release;
            const gate = new Promise((resolve) => { release = resolve; });
            told.answer = async () => { await gate; return { ok: true }; };
            const both = Promise.all([take(id), take(id)]);
            await new Promise((resolve) => setTimeout(resolve, 150));
            release();
            const [a, b] = await both;
            told.answer = { ok: true };
            assert.deepStrictEqual([a.status, b.status], [200, 200], a.text + b.text);
            assert.deepStrictEqual([a.json().again, b.json().again].sort(), [false, true]);
            assert.strictEqual(a.json().url, b.json().url);
            const later = await take(id);
            assert.strictEqual(later.status, 200);
            assert.strictEqual(later.json().again, true);
            assert.strictEqual(steers.length, 1, 'the run heard it once');
        });

        await check('a desk that could not be read hands nothing over (an error is never "no page")', async () => {
            const id = await make();
            steers.length = 0;
            page.now = async () => ({ error: 'Bot did not answer' });
            const r = await take(id);
            assert.strictEqual(r.status, 502, r.text);
            assert.strictEqual(r.json().code, 'actor.task.page_unread');
            page.now = async () => { throw new Error('socket hang up'); };
            assert.strictEqual((await take(id)).status, 502);
            page.now = async () => ({ url: 'about:blank', title: '' });
            const blank = await take(id);
            assert.strictEqual(blank.status, 409);
            assert.strictEqual(blank.json().code, 'actor.task.no_page');
            assert.deepStrictEqual(steers, []);
        });

        await check('an address with a code or a sign-in in it stays on the desk', async () => {
            const id = await make();
            steers.length = 0;
            for (const url of ['https://accounts.example.com/cb?code=4/0AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', 'https://kim:hunter2@example.com/trains']) {
                page.now = async () => ({ url, title: 'Signing in' });
                const r = await take(id);
                assert.strictEqual(r.status, 409, url);
                assert.strictEqual(r.json().code, 'actor.task.page_private');
                assert.ok(!r.text.includes('hunter2') && !r.text.includes('0AbCdEf'), 'the address is not in the answer');
            }
            assert.deepStrictEqual(steers, []);
        });

        await check('a short sign-in code, a one-time code or a signature in the address stays on the desk too', async () => {
            // A GitHub sign-in answer carries a 20-character code, a verify link a 6-digit one: too short for a token's
            // shape, so only the parameter's name says what it is. Handed over, the steer would keep it in the timeline.
            const id = await make();
            steers.length = 0;
            for (const url of [
                'https://github.com/login/oauth/callback?code=a1b2c3d4e5f6a7b8c9d0&state=xyz',
                'https://example.com/verify?otp=123456',
                'https://files.example.com/report.pdf?expires=99&sig=abc123',
                'https://app.example.com/done#code=a1b2c3d4e5f6a7b8c9d0',
                'https://app.example.com/cb?Client_Secret=hush',
            ]) {
                page.now = async () => ({ url, title: 'Signing in' });
                const r = await take(id);
                assert.strictEqual(r.status, 409, `${url}: ${r.text}`);
                assert.strictEqual(r.json().code, 'actor.task.page_private', url);
            }
            assert.deepStrictEqual(steers, [], 'the run heard none of them');
            page.now = async () => ({ url: 'https://example.com/search?q=code+review&page=2', title: 'Search' });
            assert.strictEqual((await take(id)).status, 200, 'a word in a plain query is not a code');
            page.now = async () => ({ url: PAGE, title: 'Trains to Porto' });
        });

        await check('after Actor used the desk\'s browser again, pressing again tells the run again', async () => {
            // The person took the page, then let Actor go on there ("unless I ask"); Actor went back to it. A press now
            // must reach the run: the first press's answer no longer stands for it.
            const id = await make();
            steers.length = 0;
            assert.strictEqual((await take(id)).json().again, false);
            assert.strictEqual((await take(id)).json().again, true, 'untouched since: one steer');
            assert.strictEqual(steers.length, 1);
            await store.appendEvent(s, id, { kind: 'output', at: s.iso(), step: 'tool_result', tool: 'computer_browser', text: JSON.stringify({ url: PAGE, title: 'Trains' }) });
            const r = await take(id);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().again, false, 'told again, not the old answer');
            assert.strictEqual(steers.length, 2, 'the run heard the second press');
            assert.strictEqual((await take(id)).json().again, true, 'and once more right after: still one steer for it');
            assert.strictEqual(steers.length, 2);
        });

        await check('stopped while the desk was read: nothing is handed over and the run is not told', async () => {
            const id = await make();
            steers.length = 0;
            page.now = async () => { await store.updateTask(s, id, { state: 'cancelled', finished_at: s.iso() }); return { url: PAGE, title: 'Trains' }; };
            const r = await take(id);
            assert.strictEqual(r.status, 409, r.text);
            assert.strictEqual(r.json().code, 'actor.task.ended');
            assert.deepStrictEqual(steers, []);
            page.now = async () => ({ url: PAGE, title: 'Trains' });
            assert.strictEqual((await take(id)).status, 409, 'an ended task hands nothing');
        });

        await check('a run that could not hear it hands nothing over, and pressing again tries again', async () => {
            const id = await make();
            steers.length = 0;
            told.answer = { ok: false, reason: 'this task is not running' };
            const r = await take(id);
            assert.strictEqual(r.status, 409, r.text);
            assert.strictEqual(r.json().code, 'actor.task.not_told');
            told.answer = { ok: true };
            const again = await take(id);
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().again, false, 'the failed press was not kept as done');
            assert.strictEqual(steers.length, 2);
        });

        await check('only the task\'s own person, only a Link desk, only its own desk id', async () => {
            const id = await make();
            assert.strictEqual((await take(id, bo)).status, 404);
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/desks/${encodeURIComponent(DESK)}/take-page`, { method: 'POST', headers: SAME })).status === 200, false, 'signed out');
            assert.strictEqual((await take(id, kim, `link:${MACHINE}:another`)).status, 404);
            const runId = await make('running', true);
            assert.strictEqual((await t.get(`/api/v1/tasks/${runId}/desks`, { as: kim })).json().desks[0].take_page, false);
            const r = await take(runId, kim, `run:${SESSION}`);
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.json().code, 'actor.task.no_page');
        });

        await check('a service acting for the person is offered nothing and takes nothing, even on a task it started', async () => {
            const now = Math.floor(Date.now() / 1000);
            const bearer = serviceAuth.signServiceToken({ iss: t.network.url, sub: 'svc:chat', actor_type: 'service', aud: ['openvibe.actor'], cap: ['actor.task.create', 'actor.task.read'], iat: now, exp: now + 300, jti: crypto.randomUUID() }, t.network.privatePem);
            const headers = { 'X-OV-Subject': kim.subject };
            const id = await make();
            await s.db.query('UPDATE tasks SET via = $2 WHERE id = $1', [id, 'service:chat']);
            steers.length = 0;
            const before = calls.length;
            const view = await t.get(`/api/v1/tasks/${id}/desks`, { bearer, headers });
            assert.strictEqual(view.status, 200, view.text);
            assert.strictEqual(view.json().desks[0].take_page, false, 'no button for a service');
            const r = await t.get(`/api/v1/tasks/${id}/desks/${encodeURIComponent(DESK)}/take-page`, { method: 'POST', bearer, headers });
            assert.strictEqual(r.status, 404, r.text);
            assert.strictEqual(calls.length, before, 'the desk was not read');
            assert.deepStrictEqual(steers, []);
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/desks`, { as: kim })).json().desks[0].take_page, true, 'the person still has it');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
