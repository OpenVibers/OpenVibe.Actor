'use strict';
/**
 * Item 89 (Safety, consent and secrets): the cross-adapter acceptance the safety matrix (#854) does not pin —
 * the always-ask floor cannot be allowed away at any level (proven against a rule that genuinely matches,
 * with a non-floor control), secret-bearing steps never reach the approvals table, the journal or a notice
 * (persisted evidence is safe metadata, execution input stays intact), every adapter surface is classified,
 * and the sign-in handoff (hand_to_person) is lane- and computer-bound at the day guard, attached-session
 * shape included. Waits are armed before each answer/decline/approval, then terminal outcomes asserted.
 *
 *   node test/safety-handoff.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('node:http');
const { once } = require('node:events');
const { boot, check, done } = require('./helpers/boot');
const levels = require('../server/agents/levels');
const kinds = require('../server/agents/kinds');
const allows = require('../server/agents/allows');
const actions = require('../server/agents/actions');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../server/app');
const quiet = { log() {}, info() {}, warn() {}, error() {} };

const SAME = { 'sec-fetch-site': 'same-origin' };
const SECRET = 'hunter2-sentinel-secret';
// An attached OpenVibe.Run session in the shape the real handoff accepts (pcs.isSession: ses_ + 26 Crockford chars).
const SES = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const SES_MACHINE = 'run:' + SES;
const notices = [];
const sessions = new Map(), runModes = new Map(), runActions = [];
let sessionNo = 0;
function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}
// The person a Bearer sign-in names (the Network mock's JWT), or null for anything else (Actor's service token).
const signedInAs = (req) => {
    try { return JSON.parse(Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, '').split('.')[1] || '', 'base64url').toString()).subject_id || null; } catch { return null; }
};
const mockRun = http.createServer(async (req, res) => {
    const send = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const url = new URL(req.url, 'http://127.0.0.1');
    // Actor's own calls name their subject (its service token; the opening grant of a new desk too). Giving the screen
    // back is the person's own act at Run (DESK-01): it names no subject and carries the person's own sign-in.
    const own = !req.headers['x-ov-subject'] && req.method === 'POST' && /\/control\/grant$/.test(url.pathname);
    const subject = own ? signedInAs(req) : req.headers['x-ov-subject'];
    if (own && !subject) return send({}, 401);
    if (!subject || !req.headers.authorization) return send({}, 403);
    if (url.pathname === '/api/v1/sessions' && req.method === 'GET') return send({ sessions: [sessions.get(subject)].filter(Boolean) });
    if (url.pathname === '/api/v1/sessions' && req.method === 'POST') {
        let json = ''; for await (const chunk of req) json += chunk;
        const data = JSON.parse(json);
        const id = 'ses_' + String(++sessionNo).padStart(26,'0');
        const session = { id, task_id: data.task_id, state: 'running' };
        sessions.set(subject, session);
        return send(session, 201);
    }
    const match = /^\/api\/v1\/sessions\/(ses_[0-9A-Z]{26})(.*)$/.exec(url.pathname);
    const session = sessions.get(subject);
    if (!match || !session || match[1] !== session.id) return send({}, 404);
    const action = { '/control/grant': 'back', '/profile/save': 'save', '/end': 'end' }[match[2]];
    if (!match[2] && req.method === 'GET') {
        const mode = runModes.get(subject);
        return send({ ...session, ...(mode === 'stale' ? { state: 'ended' } : {}),
            ...(mode === 'wrong-task' ? { task_id: 'unrelated-fixture-task' } : {}) });
    }
    if (!action || req.method !== 'POST') return send({},404);
    runActions.push({ subject, id: session.id, action, own });
    if (action === 'end') session.state = 'ended';
    // Run's own replies (AW-02): a save says it saved, a hand-back names the Actor as the screen's holder.
    if (action === 'save') return send({ saved: true });
    if (action === 'back') return send({ lease: { holder: { kind: 'ai', subject: 'svc:actor' } } });
    return send({ ok: true });
});

async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}

(async () => {
    mockRun.listen(0, '127.0.0.1');
    await once(mockRun, 'listening');
    const runUrl = 'http://127.0.0.1:' + mockRun.address().port;
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_RUN_URL: runUrl, ACTOR_BOT_URL: runUrl },
        notifier: { needsYou: async (n) => { notices.push(n); }, taskEnded: async () => {} } });
    const resumes = [];
    const runLoop = t.ctx.loop.run;
    t.ctx.loop.run = function (options) {
        if (options.resume) resumes.push({ id: options.taskId, event: options.waitEvent });
        return runLoop.call(this, options);
    };
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        await check('floor: every always-ask category asks at full level, even with a matching always-allow rule', async () => {
            const allow = { kind: 'computer.run', target: 'pay', rules: [{ kind: 'computer.run', target: 'pay' }] };
            assert.ok(allows.matches(allow.rules, allow.kind, allow.target), 'the control rule genuinely matches');
            const control = await levels.decide({ level: 'full', categories: [], act: 'act', allow });
            assert.deepStrictEqual([control.ask, control.allowed], [false, true], 'without a floor category the matching rule allows');
            for (const category of ['money', 'password', 'delete', 'new_recipient']) {
                const d = await levels.decide({ level: 'full', categories: [category], act: 'act', allow });
                assert.deepStrictEqual([d.ask, d.floor], [true, category], category);
            }
        });
        await check('floor kinds can never be always-allowed', async () => {
            assert.strictEqual(kinds.allowable('money'), false);
            assert.strictEqual(kinds.allowable('computer.input'), false);
            const bea = t.network.addUser('bea');
            const actor = (await api(bea)).json();
            const g = await allows.grant(t.ctx.s, 'user:' + bea.subject, actor.id, 'money', 'pay the bill');
            assert.ok(g.error, 'granting the money kind always-allow is refused');
        });
        await check('secret steps: payloads redact the secret and typing can never be always-allowed', async () => {
            const typed = actions.stepFor('computer_input', { machine: 'dev_1', action: 'type', text: SECRET });
            assert.strictEqual(typed.target, null, 'typing target is never always-allowable');
            assert.ok(!JSON.stringify(typed).includes(SECRET), 'typed secret stays out of the step payload');
            const fill = actions.stepFor('computer_browser', { machine: 'dev_1', action: 'fill', selector: '#password', text: SECRET });
            assert.strictEqual(fill.category, 'password', 'filling a password field is a floor step');
            assert.ok(!JSON.stringify(fill).includes(SECRET), 'filled secret stays out of the step payload');
        });
        await check('adapter surface: four adapters, hand_to_person only inside the DESK lanes', async () => {
            assert.deepStrictEqual(Object.keys(t.ctx.adapters.run).sort(), ['codes', 'open-model', 'openai-agent', 'openvibe-runtime']);
            assert.ok(t.ctx.registry.get('hand_to_person'), 'hand_to_person is in the tool registry');
            assert.ok(t.ctx.day.lanes.custom.tools.includes('hand_to_person'), 'DESK lanes carry the handoff');
            assert.ok(!t.ctx.day.lanes.brief_me.tools.includes('hand_to_person'), 'brief_me carries no handoff');
        });


        let fixtureNo = 0;
        const reply = (content) => ({ content });
        const call = (name, args) => ({
            tool_calls: [{ id: 'call_' + (++fixtureNo), type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        });
        const byTool = (toolName, args) => () => call(toolName, args);
        const arm = () => {
            const entered = deferred(), gate = deferred(), real = t.ctx.waits.setRemaining;
            t.ctx.waits.setRemaining = async (...args) => { entered.resolve(); await gate.promise; return real(...args); };
            return { entered: entered.promise, release() { t.ctx.waits.setRemaining = real; gate.resolve(); } };
        };
        const newRun = async (script, { lane = 'custom', computer = 'openvibe', runMode = null } = {}) => {
            t.providers.reset();
            t.providers.state.smart = 'tool';
            t.providers.state.script = script;
            const who = t.network.addUser('fixture-' + (++fixtureNo)), owner = 'user:' + who.subject;
            if (runMode) runModes.set(who.subject, runMode);
            assert.equal((await api(who, '', { computer: { kind: computer } }, 'PATCH')).status, 200);
            assert.equal((await api(who, '/goals', { text: 'A local fixture goal', lane })).status, 201);
            assert.equal((await api(who, '/resume', {})).status, 200);
            const started = await t.ctx.day.tick();
            const id = (await t.ctx.day.get(owner)).active_task || started.find(() => started.length === 1);
            assert.ok(id, 'active durable fixture task');
            return { who, owner, id };
        };
        const pending = (run, kind) => until(async () => (await api(run.who, '/asks')).json().find((q) => q.kind === kind));
        const terminal = async (r) => {
            assert.equal((await t.waitFor(r.id, undefined, 18000)).state, 'succeeded');
            await api(r.who, '/pause', {});
        };
        const choose = (r, q, body, no = false) => api(r.who, '/asks/' + q.id + (no ? '/decline' : '/answer'), body);
        // The person's own controls: the button as /you renders it, sent the way public/js/you.js sends a click
        // (data-answer → /answer with its data-text, data-decline → /decline).
        const youJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'you.js'), 'utf8');
        assert.ok(youJs.includes("(b.dataset.answer || b.dataset.decline) + (b.dataset.decline ? '/decline' : '/answer'), { text: b.dataset.text || '' }"),
            'the page script still routes data-decline to /decline and data-answer to /answer');
        const press = async (r, q, label) => {
            const html = (await t.get('/you', { as: r.who })).text;
            const article = html.split('<article class="ay-ask"').slice(1).find((a) => a.includes('"' + q.id + '"'));
            assert.ok(article, 'the Ask is on the page');
            const tag = [...article.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].find((m) => m[1] === label);
            assert.ok(tag, 'the page shows ' + label);
            const attr = (name) => (new RegExp(name + '="([^"]*)"').exec(tag[0]) || [])[1];
            const declineId = attr('data-decline'), answerId = attr('data-answer');
            return { refused: Boolean(declineId), res: await api(r.who, '/asks/' + (declineId || answerId) + (declineId ? '/decline' : '/answer'), { text: attr('data-text') || '' }) };
        };
        const proposed = (r) => until(() => t.ctx.s.db.maybe('SELECT * FROM actor_day_asks WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1', [r.id]));
        const typedFixture = 'inert desk text marker blueberry';
        const promptFixture = 'inert prompt marker paper swan';
        const cmdFixture = 'inert argument marker golden rose';

        for (const decline of [false, true]) await check('unarmed Ask is private; briefing ' + (decline ? 'decline' : 'answer') + ' reaches terminal', async () => {
            const before = notices.length, block = arm();
            try {
                const r = await newRun([call('ask_person', { kind: 'answer_question', text: 'Which city?', options: ['Paris', 'Berlin'] }), reply('Brief finished.')], { lane: 'brief_me', computer: 'none' });
                const req = await proposed(r);
                await block.entered;
                assert.deepStrictEqual((await api(r.who, '/asks')).json(), []);
                assert.deepStrictEqual((await api(r.who, '/asks?all=true')).json(), []);
                assert.deepStrictEqual((await api(r.who, '/review')).json().decisions, { waiting: [], decided: [], lapsed: [] },
                    'the review of the day does not show an unarmed Ask either');
                assert.equal(notices.length, before);
                assert.equal((await choose(r, req, { text: 'Paris' }, decline)).status, 409);
                assert.equal((await t.ctx.s.db.maybe('SELECT answered FROM actor_day_asks WHERE id=$1', [req.id])).answered, null);
                block.release();
                const q = await pending(r, 'answer_question');
                assert.equal(q.text, 'Which city?');
                const end = terminal(r);
                assert.equal((await choose(r, q, { text: 'Paris' }, decline)).status, 200);
                await end;
                // A journal row written before this release kept its text raw; the review cleans it where it reads it,
                // like the journal does.
                const a = await t.ctx.day.get(r.owner), run = await t.ctx.day.run(r.id);
                await t.ctx.s.db.query(`INSERT INTO actor_day_journal (id,actor_id,goal_id,owner,task_id,text,cost_usd,created_at)
                    VALUES ($1,$2,$3,$4,$5,$6,0,$7)`, [t.ctx.s.newId('ajr'), a.id, run.goal_id, r.owner, r.id, 'Signed in with password=' + SECRET, new Date().toISOString()]);
                const outcome = (await api(r.who, '/review')).json().runs.find((x) => x.task_id === r.id).outcome;
                assert.ok(outcome && outcome.startsWith('Signed in with') && !outcome.includes(SECRET), 'the review shows no older raw secret');
            } finally { block.release(); }
        });

        // A Pause that lands while the run is still parking (its wait armed, the person being told, the run not yet gone
        // from this process) stops the task: it is never left running until its wait's deadline.
        await check('a Pause while the run is still parking stops the task', async () => {
            const real = t.ctx.day.waitReady, paused = deferred();
            t.ctx.day.waitReady = async (taskId, waitId) => {
                t.ctx.day.waitReady = real;
                const out = await real(taskId, waitId);
                const { requester } = await t.ctx.s.db.maybe('SELECT requester FROM tasks WHERE id=$1', [taskId]);
                await t.ctx.day.setEnabled(requester, false);
                paused.resolve(taskId);
                return out;
            };
            try {
                const r = await newRun([call('ask_person', { kind: 'answer_question', text: 'Which city?', options: ['Paris', 'Berlin'] }), reply('Brief finished.')], { lane: 'brief_me', computer: 'none' });
                assert.equal(await paused.promise, r.id, 'the Pause came while this run was parking');
                assert.equal((await t.waitFor(r.id)).state, 'cancelled');
                assert.equal((await t.ctx.day.get(r.owner)).enabled, false, 'the Actor stays paused');
            } finally { t.ctx.day.waitReady = real; }
        });

        await check('selected lanes and computers still constrain the actual registry', async () => {
            const r = await newRun([call('ask_person', { kind: 'answer_question', text: 'Ready?', options: ['Yes', 'No'] }), reply('Brief finished.')], { lane: 'brief_me', computer: 'none' });
            const q = await pending(r, 'answer_question');
            const result = await t.ctx.day.guardTool(r.id, 'hand_to_person', { machine: SES_MACHINE }, t.ctx.registry.get('hand_to_person'));
            assert.ok(result.isError && /outside this goal/.test(result.text));
            assert.equal((await choose(r, q, { text: 'Yes' })).status, 200);
            await terminal(r);
            const r2 = await newRun([call('ask_person', { kind: 'answer_question', text: 'Ready?', options: ['Yes', 'No'] }), reply('Work finished.')], { computer: 'none' });
            const q2 = await pending(r2, 'answer_question');
            const denied = await t.ctx.day.guardTool(r2.id, 'hand_to_person', { machine: SES_MACHINE }, t.ctx.registry.get('hand_to_person'));
            assert.ok(denied.isError && /No computer/.test(denied.text));
            assert.equal((await choose(r2, q2, {}, true)).status, 200);
            await terminal(r2);
        });

        // control: 'api' answers with the marker as filler, 'api-decline' declines the same way; the others press the
        // page's own button of that name.
        for (const [name, args, marker, control] of [
            ['computer_input', { machine: 'any', action: 'type', text: typedFixture }, typedFixture, 'api'],
            ['computer_browser', { machine: 'any', action: 'fill', selector: '#fixture-field', text: typedFixture }, typedFixture, 'Approve'],
            ['computer_run', { machine: 'any', argv: ['fixture', '--label', cmdFixture] }, cmdFixture, 'api'],
            ['muse_run', { machine: 'any', prompt: promptFixture }, promptFixture, 'api'],
            ['computer_run', { machine: 'any', argv: ['fixture', '--label', cmdFixture] }, cmdFixture, 'api-decline'],
            ['computer_run', { machine: 'any', argv: ['fixture', '--label', cmdFixture] }, cmdFixture, 'Decline'],
            ['computer_run', { machine: 'any', argv: ['fixture', '--label', cmdFixture] }, cmdFixture, 'Not now'],
        ]) await check('protected ' + name + ' (' + control + ') preserves only safe receipts and exact execution', async () => {
            const decline = !['api', 'Approve'].includes(control);
            const reg = t.ctx.registry.get(name), original = { run: reg.run, available: reg.available }, executed = [];
            reg.available = () => true;
            reg.run = async (input) => { executed.push(input); return { text: 'Inert call finished.' }; };
            try {
                const block = arm();
                let r;
                try {
                    // One proposal: an approval runs that exact call in its own place, the model never re-sends it.
                    r = await newRun([byTool(name,args)(), reply('Fixture step finished.')]);
                    const before = await proposed(r);
                    await block.entered;
                    assert.deepStrictEqual((await api(r.who, '/asks')).json(), []);
                    assert.equal((await choose(r,before,{},decline)).status,409);
                } finally { block.release(); }
                const q = await pending(r, 'approve_action');
                assert.ok(q.evidence && typeof q.evidence.label === 'string');
                assert.deepStrictEqual(executed, []);
                if (control.startsWith('api')) assert.equal((await choose(r, q, { text: marker }, decline)).status, 200);
                else {
                    const pressed = await press(r, q, control);
                    assert.equal(pressed.res.status, 200);
                    assert.equal(pressed.refused, decline, control + (decline ? ' is a refusal control' : ' approves'));
                }
                await terminal(r);
                assert.deepStrictEqual(executed, decline ? [] : [args]);
                assert.equal((await t.ctx.s.db.maybe('SELECT answered FROM actor_day_asks WHERE id=$1', [q.id])).answered.decision, decline ? 'decline' : 'answer');
                assert.ok(!JSON.stringify(t.providers.requests).includes(marker), 'no model request after the Ask carries the protected arguments');
                const stored = await t.ctx.s.db.maybe('SELECT text,evidence,answered FROM actor_day_asks WHERE id=$1', [q.id]);
                const journal = await t.ctx.s.db.many('SELECT text,looking_at FROM actor_day_journal WHERE task_id=$1', [r.id]);
                const events = await t.ctx.s.db.many('SELECT body,ui_detail FROM task_events WHERE task_id=$1', [r.id]);
                if (!decline) {
                    // The approved call that ran in its own place says which task and attempt ran it (AW-06), like every
                    // tool step: the parked step is the first attempt's, the run that acted is the resumed one's.
                    const detail = (e) => (typeof e.ui_detail === 'string' ? JSON.parse(e.ui_detail) : e.ui_detail) || {};
                    const steps = events.filter((e) => e.body.step === 'tool_result' && e.body.tool === name).sort((a, b) => a.body.seq - b.body.seq).map(detail);
                    const parked = steps[0] && steps[0].seen_by, acted = steps.length > 1 && steps[steps.length - 1].seen_by;
                    assert.ok(parked && acted, 'both the parked step and the approved run name who ran them');
                    assert.ok(acted.task_id === r.id && acted.attribution === 'known' && acted.attempt > parked.attempt, 'the approved run is the resumed attempt\'s own action');
                }
                const wake = await t.ctx.day.wakePayload(r.id);
                const page = await api(r.who, '/page');
                for (const v of [q, stored, journal, events, wake, page.json(), notices]) {
                    assert.ok(!JSON.stringify(v).includes(marker), 'a protected marker must not reach a persisted or displayed receipt');
                }
                const continuation = resumes.find(p => p.id === r.id)?.event;
                assert.ok(continuation?.event?.event_type === 'actor.ask.answered', 'the real resumed loop receives the safe decision event');
                assert.ok(!JSON.stringify(continuation).includes(marker), 'the resumed event never contains Ask inputs or submitted filler');
                const modelEvents = t.providers.requests.flatMap(({ body }) => (body?.messages || []).map(m => m.content))
                    .flatMap(text => typeof text === 'string' ? [...text.matchAll(/<untrusted_event type="actor\.ask\.answered"[^>]*>([\s\S]*?)<\/untrusted_event>/g)] : [])
                    .map(match => match[1]);
                assert.ok(modelEvents.length && modelEvents.every(text => !text.includes(marker) && text.includes(decline ? '"decline"' : '"answer"')),
                    'the actual resumed model receives the decision event, but no protected Ask text');
                assert.ok(!JSON.stringify((await t.waitFor(r.id)).result).includes(marker), 'the saved task evidence uses safe inputs');
            } finally { Object.assign(reg, original); }
        });

        // Main's reliability rule (#940): a failed tool call backs no claim, so its evidence item is marked error. The
        // approved call that runs in its own place (runParkedCall) follows it, and its evidence stays the safe input.
        await check('an approved call that fails is marked error in the evidence and keeps its safe input', async () => {
            const reg = t.ctx.registry.get('computer_run'), original = { run: reg.run, available: reg.available }, executed = [];
            reg.available = () => true;
            reg.run = async (input) => { executed.push(input); return { text: 'Inert call failed.', isError: true }; };
            try {
                const args = { machine: 'any', argv: ['fixture', '--label', cmdFixture] };
                const r = await newRun([call('computer_run', args), reply('Fixture step finished.')]);
                const q = await pending(r, 'approve_action');
                assert.equal((await choose(r, q, {})).status, 200);
                await terminal(r);
                assert.deepStrictEqual(executed, [args], 'the approved call ran once');
                const evidence = (await t.waitFor(r.id)).result.evidence || [];
                const ran = evidence.filter((e) => e.text === 'Inert call failed.');
                assert.equal(ran.length, 1, JSON.stringify(evidence));
                assert.strictEqual(ran[0].error, true, 'the failed approved call backs no claim');
                assert.ok(!JSON.stringify(evidence).includes(cmdFixture), 'its evidence is the safe input');
            } finally { Object.assign(reg, original); }
        });

        await check('the real handoff rejects an unattached but syntactically valid session', async () => {
            const r = await newRun([call('hand_to_person', { machine: SES_MACHINE, what: 'Fixture only' }), reply('Nothing was handed over.')]);
            await terminal(r);
            assert.equal((await t.ctx.s.db.many('SELECT id FROM actor_day_asks WHERE task_id=$1 AND session_id IS NOT NULL',[r.id])).length, 0);
            assert.ok((await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id=$1',[r.id])).some(e => e.body.tool === 'hand_to_person' && e.body.is_error));
        });

        for (const mode of ['different', 'stale', 'wrong-task', 'decline', 'answer', 'stale-before-answer']) {
            await check('actual computer_desk → hand_to_person: ' + mode, async () => {
                const desk = { machine: 'any', action: 'start' };
                const r = await newRun([
                    call('computer_desk', desk),
                    call('hand_to_person', { machine: mode === 'different' ? SES_MACHINE : 'any', what: promptFixture }),
                    reply('Handoff path finished.'),
                ], { runMode: mode });
                const startAsk = await pending(r, 'approve_action');
                assert.equal((await choose(r,startAsk,{})).status,200);
                if (['different','stale','wrong-task'].includes(mode)) {
                    await terminal(r);
                    assert.equal((await t.ctx.s.db.many('SELECT id FROM actor_day_asks WHERE task_id=$1 AND session_id IS NOT NULL',[r.id])).length, 0);
                    assert.ok((await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id=$1',[r.id])).some(e => e.body.tool === 'hand_to_person' && e.body.is_error));
                    return;
                }
                const q = await pending(r,'sign_in');
                assert.equal(q.screen_url, '/you?screen=1');
                assert.ok(!q.text.includes(promptFixture));
                const selected = sessions.get(r.owner.slice(5));
                assert.ok(selected && selected.task_id === r.id);
                const ownerOps = () => runActions.filter(a => a.subject === r.owner.slice(5) && a.id === selected.id && ['save','back'].includes(a.action)).map(a => a.action);
                const prior = ownerOps().length;
                if (mode === 'stale-before-answer') {
                    // A screen that closed before the answer: the answer is kept and says so (AW-02), and nothing on that
                    // screen is saved or taken back.
                    selected.state = 'ended';
                    const kept = await choose(r,q,{text:typedFixture});
                    assert.equal(kept.status,200);
                    assert.equal(kept.json().answered.screen,'closed');
                    assert.ok(!JSON.stringify(kept.json()).includes(typedFixture), 'a sign-in answer keeps no typed words');
                    assert.deepStrictEqual(ownerOps().slice(prior),[]);
                }
                const decline = mode !== 'answer';
                assert.equal((await choose(r,q,{text:typedFixture},decline)).status,200);
                await terminal(r);
                assert.deepStrictEqual(ownerOps().slice(prior),decline ? [] : ['save','back']);
                // The hand-back reached Run with the person's own sign-in, never Actor's service token (DESK-01).
                if (!decline) assert.ok(runActions.filter(a => a.id === selected.id && a.action === 'back').pop().own, 'the screen is given back with the person\'s own sign-in');
                const wake = await t.ctx.day.wakePayload(r.id);
                assert.ok(!JSON.stringify(wake).includes(typedFixture));
                assert.ok(!JSON.stringify(t.providers.requests).includes(promptFixture), 'the resumed model never reads the handoff prompt back');
                const told = [wake.event.payload.latest, ...wake.event.payload.earlier].find(a => a.kind === 'sign_in');
                assert.equal(told.decision, mode === 'decline' ? 'decline' : 'answer', 'the first answer kept is the one the task reads');
            });
        }

        await check('a Link handoff keeps the model\'s prompt out of the journal line and the notice', async () => {
            const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
            const who = t.network.addUser('link-fixture');
            const emitted = [], noticed = [];
            const out = await t.ctx.registry.get('hand_to_person').run({ machine, what: promptFixture }, {
                config: t.config, requester: 'user:' + who.subject, taskId: 'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2A',
                day: { run: async () => ({ computer: { kind: 'link', machine_id: machine } }) },
                state: { desks: null }, signal: AbortSignal.abort(), waitForPerson: () => 1,
                emit: async (e) => { emitted.push(e); }, notifyTask: async (kind, payload) => { noticed.push(payload); },
            });
            assert.ok(out && out.data, 'the Link handoff ran');
            assert.ok(emitted.some((e) => e.step === 'text') && noticed.length, 'the person is still told, in the journal and by a notice');
            assert.ok(!JSON.stringify([emitted, noticed]).includes(promptFixture), 'the model\'s handoff prompt is not what the person is told');
        });

        // Main's guided hand-off (#930): a field on a desk host is refused before the person is called. A day run on an
        // OpenVibe computer hands over its desk-host session even when the model names machine "any", so it is refused too.
        await check('a day run on an OpenVibe computer refuses a guided field before the person is called', async () => {
            const who = t.network.addUser('host-field-fixture');
            const handed = [], emitted = [];
            const out = await t.ctx.registry.get('hand_to_person').run({ machine: 'any', what: promptFixture, field: { selector: 'input[name="avatar"]', why: 'Add your photo here.' } }, {
                config: { ...t.config, guidedHandoff: true }, requester: 'user:' + who.subject, taskId: 'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2B',
                day: { run: async () => ({ computer: { kind: 'openvibe' } }), handoff: async (...a) => { handed.push(a); return { text: 'handed' }; } },
                state: { desks: null }, signal: AbortSignal.abort(), emit: async (e) => { emitted.push(e); },
            });
            assert.strictEqual(out.isError, true, out.text);
            assert.match(JSON.parse(out.text).error, /desk host cannot outline or check it/);
            assert.deepStrictEqual([handed.length, emitted.length], [0, 0], 'neither the sign-in Ask nor the person was called');
        });

        // A stop between the guard writing the Ask and the engine arming its wait, on either side of the parking
        // checkpoint: a second app on the same database is the process that stops; this one is the restart.
        for (const side of ['after', 'before']) await check('a restart ' + side + ' the parking checkpoint shows the Ask and acts exactly once', async () => {
            const reg = t.ctx.registry.get('computer_run'), original = { run: reg.run, available: reg.available }, executed = [];
            reg.available = () => true;
            reg.run = async (input) => { executed.push(input); return { text: 'Inert call finished.' }; };
            const stopped = deferred();
            const hang = () => { stopped.resolve(); return new Promise(() => {}); };
            const checkpoints = side === 'before'
                ? { ...t.ctx.checkpoints, save: (a) => (a && a.state && a.state.parked_wait_id ? hang() : t.ctx.checkpoints.save(a)) }
                : t.ctx.checkpoints;
            const old = await createApp({ config: t.config, store: t.ctx.s, registry: t.ctx.registry, models: t.ctx.models, checkpoints, log: quiet,
                notifier: { needsYou: async (n) => { notices.push(n); }, taskEnded: async () => {} } });
            try {
                if (side === 'after') old.ctx.waits.setRemaining = hang;
                const args = { machine: 'any', argv: ['fixture', '--label', cmdFixture] };
                t.providers.reset();
                t.providers.state.smart = 'tool';
                t.providers.state.script = [call('computer_run', args), reply('Fixture step finished.')];
                const who = t.network.addUser('restart-' + side), owner = 'user:' + who.subject;
                assert.equal((await api(who, '', { computer: { kind: 'openvibe' } }, 'PATCH')).status, 200);
                assert.equal((await api(who, '/goals', { text: 'A local fixture goal', lane: 'custom' })).status, 201);
                assert.equal((await api(who, '/resume', {})).status, 200);
                const [id] = await old.ctx.day.tick();
                assert.ok(id, 'the stopping process started the run');
                await stopped.promise;
                await old.ctx.engine.stop();
                const r = { who, owner, id };
                const ask = await t.ctx.s.db.maybe('SELECT q.id,q.wait_id,w.remaining_ms FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id WHERE q.task_id=$1', [id]);
                assert.equal(ask.remaining_ms, null, 'the process stopped before the wait was armed');
                assert.deepStrictEqual((await api(who, '/asks')).json(), [], 'an unarmed Ask is private');
                const before = notices.length;
                await t.ctx.engine.resumeInterrupted();
                const q = await pending(r, 'approve_action');
                assert.equal(q.id, ask.id, 'the same Ask is shown, not a second one');
                // The Ask is listed from the moment its wait is armed; the engine tells the person right after (on
                // PostgreSQL the page can read it first), so wait for that notice rather than race it.
                const told = await until(() => notices.slice(before).some((n) => String(n.url).endsWith('?ask=' + q.id))).then(() => true, () => false);
                assert.ok(told, 'the person is told once it is armed');
                assert.equal(notices.slice(before).filter((n) => String(n.url).endsWith('?ask=' + q.id)).length, 1, 'the person is told once, not again');
                assert.deepStrictEqual(executed, [], 'nothing ran before the approval');
                assert.equal((await choose(r, q, {})).status, 200);
                await terminal(r);
                assert.deepStrictEqual(executed, [args], 'the approved call ran once');
                assert.equal((await t.ctx.s.db.many('SELECT id FROM actor_day_asks WHERE task_id=$1', [id])).length, 1);
                assert.ok(!JSON.stringify(t.providers.requests).includes(cmdFixture), 'the resumed model never reads the command line');
            } finally {
                Object.assign(reg, original);
                await old.ctx.engine.stop().catch(() => {});
                try { await old.ctx.webhooks.stop(); } catch { /* stopped */ }
                try { old.ctx.keys.client.stop(); } catch { /* stopped */ }
                try { if (old.ctx.vibeDelivery) old.ctx.vibeDelivery.stop(); } catch { /* stopped */ }
            }
        });
    } finally { await t.close(); mockRun.close(); }
    done();
})().catch((err) => { console.error(err); mockRun.close(); process.exit(1); });
