'use strict';
/**
 * Pick up a desk run (plan 129): a paused or interrupted desk run's task page offers Resume and Fork with a placement
 * picker that lists every typed placement (browser, app, desktop, attach, terminal, api, remote). The two that need
 * another product first cannot be picked; a placement only takes tools away; the card is off without
 * ACTOR_DESK_PICKUP; owner-only and same-origin.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const placements = require('../server/agents/placements');

const KEY = crypto.randomBytes(32).toString('hex');
const SAME = { 'sec-fetch-site': 'same-origin' };
const taskIdOf = (res) => String(res.headers.get('location') || '').split('#')[0].split('/').filter(Boolean).pop();
const change = (row) => (typeof row.fork_change === 'string' ? JSON.parse(row.fork_change) : row.fork_change);
const DESK_TOOLS = ['computer_desk', 'computer_run', 'computer_screen', 'computer_input', 'muse_run'];

/** A finished run made to look like a desk run that Actor's restart interrupted at its last saved step. */
async function interruptedDeskRun(t, as, { state = 'failed' } = {}) {
    t.providers.reset();
    t.providers.state.smart = 'tool';
    t.providers.state.loopTool = { name: 'calculate', arguments: JSON.stringify({ expression: '6*7' }) };
    const created = await t.get('/api/v1/tasks', { as, json: { task: 'Book the table on the site', mode: 'balanced' }, headers: SAME });
    assert.strictEqual(created.status, 201, created.text);
    const id = created.json().id;
    const ended = await t.waitFor(id);
    assert.strictEqual(ended.state, 'succeeded', ended.error_detail || '');
    // The run had a desk: its own computer_desk result, and the desk tools on its allow-list.
    await store.appendEvent(t.ctx.s, id, { kind: 'output', step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ watch: 'https://openvibe.link/machines/dev_01JZ0000000000000000000AAA/screen?desk=desk-a', running: true, kind: 'browser' }) });
    for (const { step } of await t.ctx.checkpoints.list(id)) {
        const cp = await t.ctx.checkpoints.at(id, step);
        await t.ctx.checkpoints.save({ taskId: id, step, state: { ...cp.state, allow: [...new Set([...(cp.state.allow || []), ...DESK_TOOLS])] } });
    }
    await store.updateTask(t.ctx.s, id, state === 'failed'
        ? { state: 'failed', error_code: 'actor.task.interrupted', error_detail: 'Actor restarted.' }
        : { state: 'cancelled' });
    return id;
}

(async () => {
    await check('the placements: all seven typed kinds in order, attach and remote not yet, and what a run lacks greyed out', async () => {
        assert.deepStrictEqual(placements.KINDS, ['browser', 'app', 'desktop', 'attach', 'terminal', 'api', 'remote']);
        const none = placements.list([]);
        assert.deepStrictEqual(none.filter((k) => k.ready).map((k) => k.kind), ['api']);
        const desk = placements.list(DESK_TOOLS);
        assert.deepStrictEqual(desk.filter((k) => k.ready).map((k) => k.kind), ['browser', 'app', 'desktop', 'terminal', 'api']);
        assert.ok(desk.filter((k) => !k.ready).every((k) => /Not here yet/.test(k.why)));
        assert.ok(placements.drops('api').includes('computer_run') && placements.drops('api').includes('computer_desk'));
        assert.ok(placements.drops('terminal').includes('computer_desk') && !placements.drops('terminal').includes('computer_run'));
        assert.deepStrictEqual(placements.drops('browser'), []);
        // muse_run runs code on the person's computer as the person: neither "no computer" nor a terminal keeps it.
        assert.ok(placements.drops('api').includes('muse_run'), '"no computer" drops muse_run');
        assert.ok(placements.drops('terminal').includes('muse_run'), 'a terminal drops muse_run');
        // computer_copy_file writes on another of the person's computers: neither "no computer" nor a terminal keeps it.
        assert.ok(placements.drops('api').includes('computer_copy_file'), '"no computer" drops computer_copy_file');
        assert.ok(placements.drops('terminal').includes('computer_copy_file'), 'a terminal drops computer_copy_file');
        assert.strictEqual(placements.lastDeskKind([{ step: 'tool_result', tool: 'computer_desk', text: '{"watch":"https://x","running":true,"kind":"browser"}' }]), 'browser');
        assert.strictEqual(placements.lastDeskKind([{ step: 'tool_result', tool: 'calculate', text: '{"running":true}' }]), null);
    });

    await check('every tool that reaches the person\'s computers is dropped on "no computer", and every one but the terminal\'s on a terminal', async () => {
        const dir = path.join(__dirname, '..', 'server', 'runtime', 'tools');
        const TERMINAL = new Set(['computer_run', 'computer_read', 'computer_write', 'computer_list', 'list_my_computers']);
        const reach = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.startsWith('_') && f !== 'index.js')
            .filter((f) => /\bpcs\./.test(fs.readFileSync(path.join(dir, f), 'utf8')))
            .map((f) => require(path.join(dir, f)).name);
        assert.ok(reach.includes('muse_run') && reach.includes('computer_desk'), `the scan finds the computer tools: ${reach}`);
        const api = new Set(placements.drops('api'));
        assert.deepStrictEqual(reach.filter((n) => !api.has(n)), [], '"no computer" keeps none of them');
        const terminal = new Set(placements.drops('terminal'));
        assert.deepStrictEqual(reach.filter((n) => !TERMINAL.has(n) && !terminal.has(n)), [], 'a terminal keeps only its own');
        for (const n of TERMINAL) assert.ok(!terminal.has(n), `a terminal keeps ${n}`);
    });

    await check('switched off: no card and no route, even for an interrupted desk run', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
        try {
            t.config.loop.selfReflections = 0;
            const ann = t.network.addUser('ann');
            const id = await interruptedDeskRun(t, ann);
            const page = await t.get(`/tasks/${id}`, { as: ann });
            assert.strictEqual(page.status, 200);
            assert.doesNotMatch(page.text, /Pick up this desk run/);
            const post = await t.get(`/tasks/${id}/pick-up`, { as: ann, form: { do: 'resume', placement: 'browser' }, headers: SAME });
            assert.strictEqual(post.status, 404);
        } finally { await t.close(); }
    });

    await check('an interrupted desk run: the picker lists every placement, resume and fork start new runs on the one picked', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY, ACTOR_DESK_PICKUP: '1' } });
        try {
            t.config.loop.selfReflections = 0;
            const zoe = t.network.addUser('zoe');
            const lee = t.network.addUser('lee');
            const id = await interruptedDeskRun(t, zoe);

            const page = await t.get(`/tasks/${id}`, { as: zoe });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /Pick up this desk run/);
            assert.match(page.text, /Actor restarted while it ran at step \d+/);
            assert.match(page.text, new RegExp(`action="/tasks/${id}/pick-up"`));
            for (const k of placements.KINDS) assert.match(page.text, new RegExp(`name="placement" value="${k}"`), k);
            assert.match(page.text, /value="browser" checked/, 'the placement it had is picked');
            assert.match(page.text, /value="attach" disabled/);
            assert.match(page.text, /value="remote" disabled/);
            assert.match(page.text, /A browser \(before\)/);
            assert.doesNotMatch((await t.get(`/tasks/${id}`, { as: lee })).text, /Pick up this desk run/, 'a stranger sees no card');

            assert.strictEqual((await t.get(`/tasks/${id}/pick-up`, { as: zoe, form: { do: 'resume', placement: 'desktop' } })).status, 403, 'it needs this origin');
            assert.strictEqual((await t.get(`/tasks/${id}/pick-up`, { as: lee, form: { do: 'resume', placement: 'desktop' }, headers: SAME })).status, 404, 'a stranger cannot pick it up');
            const attach = await t.get(`/tasks/${id}/pick-up`, { as: zoe, form: { do: 'resume', placement: 'attach' }, headers: SAME });
            assert.strictEqual(attach.status, 303);
            assert.match(String(attach.headers.get('location')), /pickup=placement/, 'attach cannot be picked yet');
            const refused = await t.get(`/tasks/${id}?view=details&pickup=placement`, { as: zoe });
            assert.match(refused.text, /Pick where it runs/);

            // Resume on a whole desktop: a new run from the last saved step, told where to go on.
            const last = (await t.ctx.checkpoints.last(id)).step;
            const resumed = await t.get(`/tasks/${id}/pick-up`, { as: zoe, form: { do: 'resume', placement: 'desktop' }, headers: SAME });
            assert.strictEqual(resumed.status, 303, resumed.text);
            const resumedId = taskIdOf(resumed);
            assert.notStrictEqual(resumedId, id);
            const resumedRow = await t.waitFor(resumedId);
            assert.strictEqual(resumedRow.parent_id, id);
            assert.strictEqual(Number(resumedRow.fork_of_step), last, 'resume goes on from the last saved step');
            assert.deepStrictEqual(change(resumedRow), { kind: 'placement', placement: 'desktop', from: 'resume' });
            const events = await store.eventsAfter(t.ctx.s, resumedId, 0);
            assert.ok(events.some((e) => e.step === 'fork' && String(e.text) === `Resumed from step ${last} on a whole desktop.`), 'the page says where it went on');
            const cp = await t.ctx.checkpoints.last(resumedId);
            assert.ok(JSON.stringify(cp.state.messages).includes('kind \\"desktop\\"'), 'the run is told the placement');
            assert.ok((cp.state.allow || []).includes('muse_run'), 'a whole desktop keeps the run\'s muse_run (so the fork below is a real test)');
            assert.strictEqual((await store.getTask(t.ctx.s, id)).state, 'failed', 'the interrupted task stays as it was');

            // Fork with no computer: the computer tools are gone from the new run.
            const forked = await t.get(`/tasks/${id}/pick-up`, { as: zoe, form: { do: 'fork', placement: 'api', step: '1' }, headers: SAME });
            assert.strictEqual(forked.status, 303, forked.text);
            const forkId = taskIdOf(forked);
            const forkRow = await t.waitFor(forkId);
            assert.deepStrictEqual(change(forkRow), { kind: 'placement', placement: 'api', from: 'fork' });
            const forkCp = await t.ctx.checkpoints.last(forkId);
            assert.ok((forkCp.state.allow || []).every((name) => !/^computer_|^list_my_computers$|^hand_to_person$/.test(name)), 'no computer tool on "no computer"');
            assert.ok(!(forkCp.state.allow || []).includes('muse_run'), 'no muse_run on "no computer": it runs code on the person\'s computer');
            const forkEvents = await store.eventsAfter(t.ctx.s, forkId, 0);
            assert.ok(forkEvents.some((e) => e.step === 'fork' && /Forked from step 1 to run on no computer/.test(String(e.text))));
            const badStep = await t.get(`/tasks/${id}/pick-up`, { as: zoe, form: { do: 'fork', placement: 'api', step: '99' }, headers: SAME });
            assert.match(String(badStep.headers.get('location')), /pickup=step/);
        } finally { await t.close(); }
    });

    await check('a paused (stopped) desk run is offered too; a run that never had a desk is not', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY, ACTOR_DESK_PICKUP: '1' } });
        try {
            t.config.loop.selfReflections = 0;
            const bo = t.network.addUser('bo');
            const id = await interruptedDeskRun(t, bo, { state: 'cancelled' });
            const page = await t.get(`/tasks/${id}`, { as: bo });
            assert.match(page.text, /It was stopped at step \d+/);
            t.providers.reset();
            t.providers.state.smart = 'tool';
            t.providers.state.loopTool = { name: 'calculate', arguments: JSON.stringify({ expression: '1+1' }) };
            const plain = (await t.get('/api/v1/tasks', { as: bo, json: { task: 'One plus one?', mode: 'balanced' }, headers: SAME })).json().id;
            await t.waitFor(plain);
            await store.updateTask(t.ctx.s, plain, { state: 'failed', error_code: 'actor.task.interrupted' });
            assert.doesNotMatch((await t.get(`/tasks/${plain}`, { as: bo })).text, /Pick up this desk run/);
        } finally { await t.close(); }
    });

    await check('an action in flight after the step: the run that could do it again waits for the person to say so', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY, ACTOR_DESK_PICKUP: '1' } });
        try {
            t.config.loop.selfReflections = 0;
            const ida = t.network.addUser('ida');
            const id = await interruptedDeskRun(t, ida);
            // Actor restarted inside a click: the newest saved step holds the acting call that had not returned.
            const clean = await t.ctx.checkpoints.last(id);
            const inFlight = clean.step + 1;
            await t.ctx.checkpoints.save({ taskId: id, step: inFlight, state: { ...clean.state, acting: [{ call_id: 'call_book', tool: 'computer_input', input: { action: 'click', x: 10, y: 20 }, step: inFlight }] } });

            const page = await t.get(`/tasks/${id}`, { as: ida });
            assert.match(page.text, new RegExp(`at step ${clean.step}\\b`), 'resume offers the last step that did not stop mid-action');
            const resume = await t.get(`/tasks/${id}/pick-up`, { as: ida, form: { do: 'resume', placement: 'browser' }, headers: SAME });
            assert.strictEqual(resume.status, 303);
            const ask = String(resume.headers.get('location'));
            assert.match(ask, /pickup=again/, 'a resume that can click again is not started unseen');
            assert.strictEqual((await t.ctx.s.db.many('SELECT id FROM tasks WHERE parent_id = $1', [id])).length, 0, 'nothing started yet');
            const confirm = await t.get(ask.replace(/^https?:\/\/[^/]+/, '').split('#')[0], { as: ida });
            assert.match(confirm.text, /can do these again/);
            assert.match(confirm.text, /\(computer_input\)/);
            assert.match(confirm.text, /name="again" value="1"/);
            const yes = await t.get(`/tasks/${id}/pick-up`, { as: ida, form: { do: 'resume', placement: 'browser', again: '1' }, headers: SAME });
            assert.strictEqual(yes.status, 303);
            const row = await t.waitFor(taskIdOf(yes));
            assert.strictEqual(row.parent_id, id);
            assert.strictEqual(Number(row.fork_of_step), clean.step);

            // The fork page says the same for the same step (the twin path).
            const forkPage = await t.get(`/tasks/${id}/fork?step=${clean.step}`, { as: ida });
            assert.match(forkPage.text, /A fork can do these again:.*\(computer_input\)/s);
        } finally { await t.close(); }
    });

    await check('a saved step that cannot be read is not skipped for an older one', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY, ACTOR_DESK_PICKUP: '1' } });
        try {
            t.config.loop.selfReflections = 0;
            const jo = t.network.addUser('jo');
            const id = await interruptedDeskRun(t, jo);
            const newest = (await t.ctx.checkpoints.last(id)).step;
            const at = t.ctx.checkpoints.at;
            t.ctx.checkpoints.at = async (taskId, step) => {
                if (taskId === id && Number(step) === newest) throw new Error('the database went away');
                return at(taskId, step);
            };
            try {
                const res = await t.get(`/tasks/${id}/pick-up`, { as: jo, form: { do: 'resume', placement: 'browser' }, headers: SAME });
                assert.strictEqual(res.status, 503, `answered ${res.status} ${res.headers.get('location') || ''}`);
                assert.doesNotMatch((await t.get(`/tasks/${id}`, { as: jo })).text, /Pick up this desk run/);
            } finally { t.ctx.checkpoints.at = at; }
            const kids = await t.ctx.s.db.many('SELECT id FROM tasks WHERE parent_id = $1', [id]);
            assert.strictEqual(kids.length, 0, 'no run started from an older step');
        } finally { await t.close(); }
    });

    await check('the same form sent twice starts one run, on pick-up and on fork', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY, ACTOR_DESK_PICKUP: '1' } });
        try {
            t.config.loop.selfReflections = 0;
            const kim = t.network.addUser('kim');
            const id = await interruptedDeskRun(t, kim);
            const page = await t.get(`/tasks/${id}`, { as: kim });
            const key = (/name="key" value="([A-Za-z0-9_-]+)"/.exec(page.text) || [])[1];
            assert.ok(key, 'the card carries a one-time key');
            const send = () => t.get(`/tasks/${id}/pick-up`, { as: kim, form: { do: 'resume', placement: 'browser', key }, headers: SAME });
            const [a, b] = await Promise.all([send(), send()]);
            const again = await send();
            assert.strictEqual(a.status, 303);
            assert.strictEqual(taskIdOf(a), taskIdOf(b), 'a double click starts one run');
            assert.strictEqual(taskIdOf(a), taskIdOf(again), 'a retry lands on the same run');
            await t.waitFor(taskIdOf(a));
            const step = (await t.ctx.checkpoints.last(id)).step;
            const dialog = await t.get(`/tasks/${id}/fork?step=${step}`, { as: kim });
            const forkKey = (/name="key" value="([A-Za-z0-9_-]+)"/.exec(dialog.text) || [])[1];
            assert.ok(forkKey, 'the fork dialog carries one too');
            const fork = () => t.get(`/tasks/${id}/fork`, { as: kim, form: { step: String(step), change: 'instruction', instruction: 'Pick the window seat.', key: forkKey }, headers: SAME });
            const [f1, f2] = await Promise.all([fork(), fork()]);
            assert.strictEqual(f1.status, 303);
            assert.strictEqual(taskIdOf(f1), taskIdOf(f2));
            await t.waitFor(taskIdOf(f1));
            const kids = await t.ctx.s.db.many('SELECT id FROM tasks WHERE parent_id = $1', [id]);
            assert.strictEqual(kids.length, 2, 'one resume and one fork');
        } finally { await t.close(); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
