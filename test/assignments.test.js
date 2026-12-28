'use strict';
/**
 * The assignment tree (plan §12 A-2): every hand-off is one node — a person's task, a routine run, outside work,
 * an agent's consult, a Codes or Space task. The root's budget is the tree's budget; the effective level is
 * inherited only along a person's or routine's line; a cancel cascades and stops the tasks below. The API is
 * owner-only (another person gets 404), an existing task gets its root lazily, and every step event carries the
 * assignment id so the Dock can draw the tree later.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const assignments = require('../server/agents/assignments');
const personal = require('../server/agents/personal');
const contacts = require('../server/agents/contacts');
const store = require('../server/tasks/store');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const state = { hang: false, probe: null };
    const t = await boot({
        loop: {
            close: async () => {},
            run: async (args) => {
                if (state.probe) { const probe = state.probe; state.probe = null; await probe(args); }
                if (state.hang) {
                    return new Promise((resolve, reject) => {
                        const stop = () => reject(Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' }));
                        if (args.signal.aborted) return stop();
                        args.signal.addEventListener('abort', stop, { once: true });
                    });
                }
                return { text: 'Done.', sources: [], evidence: [], model: 'fake' };
            },
        },
    });
    try {
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const owner = `user:${ada.subject}`;
        const s = t.ctx.s;
        const create = (json) => t.get('/api/v1/tasks', { as: ada, json, headers: SAME });
        const rootOf = (taskId) => s.db.maybe('SELECT * FROM actor_assignments WHERE task_id = $1 AND depth = 0', [taskId]);
        const validNode = (node) => { const v = contracts.validate('actor.assignment@1', node); assert.ok(v.valid, JSON.stringify(v.errors)); };

        const first = await create({ task: 'Say hi' });
        assert.strictEqual(first.status, 201, first.text);
        const firstRow = await t.waitFor(first.json().id);
        const firstRoot = await rootOf(firstRow.id);

        await check('a person\'s task is one root node, and its owner reads the node and its children', async () => {
            assert.ok(firstRoot, 'the root exists with the task');
            assert.deepStrictEqual([firstRoot.origin, firstRoot.depth, firstRoot.parent, firstRoot.task_id, firstRoot.state], ['person', 0, null, firstRow.id, 'succeeded']);
            validNode(assignments.wire(firstRoot));
            const res = await t.get(`/api/v1/assignments/${firstRoot.id}`, { as: ada });
            assert.strictEqual(res.status, 200, res.text);
            const body = res.json();
            assert.strictEqual(body.assignment.id, firstRoot.id);
            assert.deepStrictEqual(body.children, []);
            assert.ok(contracts.validate('actor.assignment-tree@1', body).valid);
            assert.strictEqual((await t.get(`/api/v1/assignments/${firstRoot.id}`, { as: bo })).status, 404, 'another person gets 404');
            assert.strictEqual((await t.get('/api/v1/assignments/asg_01JAB2C3D4E5F6G7H8J9K0MNPS', { as: ada })).status, 404, 'a node that does not exist is the same 404');
        });

        await check('every step event names its assignment node', async () => {
            const rows = await s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [firstRow.id]);
            const events = rows.map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body));
            const outputs = events.filter((e) => e.kind === 'output');
            assert.ok(outputs.length > 0, 'the run emitted steps');
            for (const e of outputs) {
                assert.strictEqual(e.assignment_id, firstRoot.id, JSON.stringify(e));
                assert.ok(contracts.validate('actor.task-event@2', e).valid, JSON.stringify(contracts.validate('actor.task-event@2', e).errors));
            }
        });

        await check('the level is inherited along a person\'s line, never from outside work', async () => {
            state.hang = true;
            const full = (await contacts.create(s, t.config, owner, { name: 'Full', level: 'full' })).row;
            const r = await create({ task: 'Full work', agent_id: full.id, level: 'full' });
            const row = await t.waitFor(r.json().id, ['running']);
            const root = await rootOf(row.id);
            assert.strictEqual(root.effective_level, 'full');
            const child = await assignments.openChild(s, { owner, parent: root, mode: 'consult', reply: 'resume', level: 'ask' });
            assert.ok(child && child.id, JSON.stringify(child));
            assert.strictEqual(child.level, 'ask', 'the child names its own level');
            assert.strictEqual(child.effective_level, 'full', 'the person\'s line passes its level down');
            assert.strictEqual(child.root, root.id);
            assert.strictEqual(child.depth, 1);
            assert.strictEqual(child.budget_usd, root.budget_usd);
            await t.ctx.engine.cancel(row.id, owner);

            const outside = await require('../server/tasks/create').createTask({
                s, config: t.config, engine: t.ctx.engine, webhooks: t.ctx.webhooks,
                principal: { requester: owner, via: null, project: null },
                body: { task: 'Outside work', level: 'full' }, assignmentOrigin: 'outside',
            });
            assert.strictEqual(outside.status, 201, JSON.stringify(outside));
            await t.waitFor(outside.task.id, ['running']);
            const outsideRoot = await rootOf(outside.task.id);
            assert.strictEqual(outsideRoot.origin, 'outside');
            const below = await assignments.openChild(s, { owner, parent: outsideRoot, mode: 'consult', reply: 'resume', level: 'ask' });
            assert.ok(below && below.id, JSON.stringify(below));
            assert.strictEqual(below.effective_level, 'ask', 'outside work passes no level down');
            await t.ctx.engine.cancel(outside.task.id, owner);
            state.hang = false;
        });

        await check('a routine starting a run is origin routine', async () => {
            const agent = (await personal.create(s, t.config, owner, { name: 'Morning', instructions: 'Summarise the inbox.' })).row;
            const out = await personal.run({ ...t.ctx, s, config: t.config }, agent, '', { origin: 'routine' });
            assert.strictEqual(out.status, 201, JSON.stringify(out));
            await t.waitFor(out.task.id);
            const root = await rootOf(out.task.id);
            assert.strictEqual(root.origin, 'routine');
            assert.strictEqual(root.agent_id, agent.id);
        });

        await check('the root\'s budget stops a child when it is spent', async () => {
            const r = await create({ task: 'Budget work', level: 'full' });
            const row = await t.waitFor(r.json().id);
            const root = await rootOf(row.id);
            await s.db.query('UPDATE actor_assignments SET state = \'running\', budget_usd = 0.05 WHERE id = $1', [root.id]);
            await s.db.query('UPDATE tasks SET cost_usd = 0.06 WHERE id = $1', [row.id]);
            const before = Number(await s.db.value('SELECT count(*) FROM actor_assignments WHERE parent = $1', [root.id]));
            const out = await assignments.openChild(s, { owner, parent: { ...root, state: 'running', budget_usd: 0.05 }, level: 'ask' });
            assert.strictEqual(out.code, 'actor.assignment.budget');
            assert.strictEqual(out.status, 429);
            const after = Number(await s.db.value('SELECT count(*) FROM actor_assignments WHERE parent = $1', [root.id]));
            assert.strictEqual(after, before, 'nothing was added');
        });

        await check('a child holds a subset of its parent\'s tools, files and budget, or it is not opened', async () => {
            state.hang = true;
            const r = await create({ task: 'Grant work', level: 'ask' });
            const row = await t.waitFor(r.json().id, ['running']);
            const root = await rootOf(row.id);
            const remaining = Number(root.budget_usd);
            assert.ok(remaining > 0.02, `the root has a budget to share (${remaining})`);
            const child = await assignments.openChild(s, { owner, parent: root, mode: 'work', state: 'running',
                grant: { tools: ['read_page', 'search_web'], files: ['src/', './docs'], budget_usd: 0.02 } });
            assert.ok(child && child.id, JSON.stringify(child));
            assert.deepStrictEqual([child.grant_tools, child.grant_files, child.grant_budget_usd], [['read_page', 'search_web'], ['src', 'docs'], 0.02]);
            validNode(assignments.wire(child));

            const count = async () => Number(await s.db.value('SELECT count(*) FROM actor_assignments WHERE parent = $1', [child.id]));
            for (const [grant, what] of [
                [{ tools: ['read_page', 'computer_run'] }, 'tool computer_run'],
                [{ files: ['src/app.js', 'secrets'] }, 'file secrets'],
                [{ files: ['.'] }, 'file .'],
                [{ budget_usd: 0.03 }, 'budget $0.03'],
            ]) {
                const out = await assignments.openChild(s, { owner, parent: child, mode: 'consult', grant });
                assert.strictEqual(out.code, 'actor.assignment.wider', JSON.stringify(out));
                assert.strictEqual(out.status, 403);
                assert.ok(out.error.includes(what), out.error);
            }
            const tooMuch = await assignments.openChild(s, { owner, parent: root, mode: 'work', grant: { budget_usd: remaining + 1 } });
            assert.strictEqual(tooMuch.code, 'actor.assignment.wider', 'never more than the root has left');
            for (const grant of [{ files: ['../etc/passwd'] }, { files: ['/etc'] }, { tools: ['no spaces'] }, { budget_usd: -1 }, ['read_page']]) {
                const out = await assignments.openChild(s, { owner, parent: child, mode: 'consult', grant });
                assert.strictEqual(out.code, 'actor.assignment.grant', JSON.stringify(grant));
                assert.strictEqual(out.status, 422);
            }
            assert.strictEqual(await count(), 0, 'nothing wider or malformed was opened');

            const narrower = await assignments.openChild(s, { owner, parent: child, mode: 'consult',
                grant: { tools: ['read_page'], files: ['src/app.js'], budget_usd: 0.01 } });
            assert.deepStrictEqual([narrower.grant_tools, narrower.grant_files, narrower.grant_budget_usd], [['read_page'], ['src/app.js'], 0.01]);
            const inherits = await assignments.openChild(s, { owner, parent: narrower, mode: 'consult' });
            assert.deepStrictEqual([inherits.grant_tools, inherits.grant_files, inherits.grant_budget_usd], [['read_page'], ['src/app.js'], 0.01], 'asking nothing is the parent\'s grant, not more');
            assert.strictEqual(inherits.depth, 3);

            const full = (await contacts.create(s, t.config, owner, { name: 'Bold', level: 'full' })).row;
            const bold = await assignments.openChild(s, { owner, parent: root, mode: 'consult', agentId: full.id });
            assert.strictEqual(bold.level, 'full', 'the agent keeps its own level on the node');
            assert.strictEqual(bold.effective_level, 'ask', 'but never runs above the level its line was granted');
            await t.ctx.engine.cancel(row.id, owner);
            state.hang = false;
        });

        await check('typed-v1-legacy: a grant is read strictly up the whole line, and an unreadable one opens nothing', async () => {
            state.hang = true;
            const r = await create({ task: 'Line work', level: 'ask' });
            const row = await t.waitFor(r.json().id, ['running']);
            const root = await rootOf(row.id);
            const count = async (parentId) => Number(await s.db.value('SELECT count(*) FROM actor_assignments WHERE parent = $1', [parentId]));
            const narrow = await assignments.openChild(s, { owner, parent: root, mode: 'work', state: 'running', grant: { tools: ['read_page'], files: ['src'], budget_usd: 0.01 } });
            assert.ok(narrow && narrow.id, JSON.stringify(narrow));
            // A node from before plan 246 holds NULL columns: "as its parent", which is the narrow line above it, not everything.
            const legacy = await assignments.openChild(s, { owner, parent: narrow, mode: 'work', state: 'running' });
            await s.db.query('UPDATE actor_assignments SET grant_tools = NULL, grant_files = NULL, grant_budget_usd = NULL WHERE id = $1', [legacy.id]);
            const legacyRow = await s.db.maybe('SELECT * FROM actor_assignments WHERE id = $1', [legacy.id]);
            for (const [grant, what] of [[{ tools: ['search_web'] }, 'tool search_web'], [{ files: ['docs'] }, 'file docs'], [{ budget_usd: 0.02 }, 'budget $0.02']]) {
                const out = await assignments.openChild(s, { owner, parent: legacyRow, mode: 'consult', grant });
                assert.strictEqual(out.code, 'actor.assignment.wider', `${what}: ${JSON.stringify(out)}`);
                assert.ok(out.error.includes(what), out.error);
            }
            const below = await assignments.openChild(s, { owner, parent: legacyRow, mode: 'consult' });
            assert.deepStrictEqual([below.grant_tools, below.grant_files, below.grant_budget_usd], [['read_page'], ['src'], 0.01], 'a legacy node passes down its line\'s grant');
            await assignments.closeChild(s, owner, below.id, 'succeeded');
            // A typed or otherwise unreadable stored grant is no grant: nothing opens below it.
            for (const [column, value] of [['grant_tools', { v: 1, tools: ['read_page'] }], ['grant_tools', [1, 2]], ['grant_files', ['/etc']], ['grant_files', '"src"']]) {
                await s.db.query('UPDATE actor_assignments SET grant_tools = NULL, grant_files = NULL WHERE id = $1', [legacy.id]);
                await s.db.query(`UPDATE actor_assignments SET ${column} = $2::jsonb WHERE id = $1`, [legacy.id, JSON.stringify(value)]);
                const typed = await s.db.maybe('SELECT * FROM actor_assignments WHERE id = $1', [legacy.id]);
                const before = await count(legacy.id);
                const out = await assignments.openChild(s, { owner, parent: typed, mode: 'consult' });
                assert.strictEqual(out.code, 'actor.assignment.grant', `${column}=${JSON.stringify(value)}: ${JSON.stringify(out)}`);
                assert.strictEqual(out.status, 409);
                assert.strictEqual(await count(legacy.id), before, 'nothing was opened');
            }
            // The level is the stored one: a caller's copy that claims more lifts nothing.
            const full = (await contacts.create(s, t.config, owner, { name: 'Loud', level: 'full' })).row;
            const lifted = await assignments.openChild(s, { owner, parent: { ...narrow, effective_level: 'full', origin: 'person' }, mode: 'consult', agentId: full.id, level: 'full' });
            assert.strictEqual(lifted.effective_level, 'ask', 'never above the stored level of the parent');
            await t.ctx.engine.cancel(row.id, owner);
            await t.waitFor(row.id, ['cancelled']);
            state.hang = false;
        });

        await check('budget-sibling-reservations: an omitted budget is one concrete cap, and open siblings never hold more than the root has left', async () => {
            state.hang = true;
            // The run meters its classification before its loop and writes its own total over tasks.cost_usd: the
            // spend below is set once the run is in the loop, or a late meter replaces it (CI, 12-26: 0.049928 !== 0.02).
            const inLoop = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('the run never reached its loop')), 15_000);
                timer.unref();
                state.probe = async () => { clearTimeout(timer); resolve(); };
            });
            const r = await create({ task: 'Money work', level: 'ask' });
            const row = await t.waitFor(r.json().id, ['running']);
            await inLoop;
            const root = await rootOf(row.id);
            await s.db.query('UPDATE actor_assignments SET budget_usd = 0.05 WHERE id = $1', [root.id]);
            await s.db.query('UPDATE tasks SET cost_usd = 0.03 WHERE id = $1', [row.id]);
            const fresh = { ...root, budget_usd: 0.05 };
            // $0.02 left: a child that names no budget holds exactly that, not "unlimited".
            const a = await assignments.openChild(s, { owner, parent: fresh, mode: 'consult', taskId: row.id, state: 'running' });
            assert.ok(a && a.id, JSON.stringify(a));
            assert.strictEqual(a.grant_budget_usd, 0.02, 'one concrete cap: what the root has left');
            // While it is open, it holds that money: a sibling gets nothing more.
            const b = await assignments.openChild(s, { owner, parent: fresh, mode: 'consult', grant: { budget_usd: 0.01 } });
            assert.strictEqual(b.code, 'actor.assignment.wider', JSON.stringify(b));
            const zero = await assignments.openChild(s, { owner, parent: fresh, mode: 'notify' });
            assert.strictEqual(zero.grant_budget_usd, 0, 'an omitted budget beside it is $0');
            await assignments.closeChild(s, owner, zero.id, 'succeeded');
            // It ends having spent $0.005 (metered into the task): its hold is released, its spend stays counted.
            await s.db.query('UPDATE tasks SET cost_usd = 0.035 WHERE id = $1', [row.id]);
            const ended = await assignments.closeChild(s, owner, a.id, 'succeeded', { spentUsd: 0.005 });
            assert.deepStrictEqual([ended.state, ended.budget_spent_usd], ['succeeded', 0.005]);
            // Two children asked at the same moment for $0.01 each, with $0.015 left: one is admitted, never both.
            const both = await Promise.all([1, 2].map(() => assignments.openChild(s, { owner, parent: fresh, mode: 'consult', state: 'running', grant: { budget_usd: 0.01 } })));
            assert.strictEqual(both.filter((x) => x && x.id).length, 1, JSON.stringify(both));
            assert.strictEqual(both.filter((x) => x && x.code === 'actor.assignment.wider').length, 1);
            const rest = await assignments.openChild(s, { owner, parent: fresh, mode: 'consult' });
            assert.strictEqual(rest.grant_budget_usd, 0.005, 'what is left after the open sibling\'s hold');
            const held = Number(await s.db.value(`SELECT COALESCE(SUM(grant_budget_usd), 0) FROM actor_assignments WHERE parent = $1 AND state IN ('queued','running','waiting')`, [root.id]));
            assert.ok(held <= 0.015 + 1e-9, `open holds never pass what the root has left (${held})`);
            await t.ctx.engine.cancel(row.id, owner);
            await t.waitFor(row.id, ['cancelled']);
            state.hang = false;
        });

        await check('cancel-admit-settle: a Stop and a child\'s open or return give one end in either order', async () => {
            state.hang = true;
            // Stop first, then a child is opened from a copy of the line taken before it: refused, nothing opened.
            const r1 = await create({ task: 'Stop then open', level: 'ask' });
            const row1 = await t.waitFor(r1.json().id, ['running']);
            const seen = await rootOf(row1.id);
            await t.ctx.engine.cancel(row1.id, owner);
            await t.waitFor(row1.id, ['cancelled']);
            const late = await assignments.openChild(s, { owner, parent: seen, mode: 'consult', taskId: row1.id, state: 'running' });
            assert.strictEqual(late.code, 'actor.assignment.ended', JSON.stringify(late));
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM actor_assignments WHERE parent = $1', [seen.id])), 0);

            // Open, then Stop, then the child returns: it stays cancelled (the return does not rewrite it).
            const r2 = await create({ task: 'Open then stop', level: 'ask' });
            const row2 = await t.waitFor(r2.json().id, ['running']);
            const root2 = await rootOf(row2.id);
            const open = await assignments.openChild(s, { owner, parent: root2, mode: 'consult', taskId: row2.id, state: 'running' });
            const done = await assignments.openChild(s, { owner, parent: root2, mode: 'consult', taskId: row2.id, state: 'running' });
            // The other one returned before the Stop: it keeps its own end.
            assert.strictEqual((await assignments.closeChild(s, owner, done.id, 'succeeded', { spentUsd: 0 })).state, 'succeeded');
            await t.ctx.engine.cancel(row2.id, owner);
            await t.waitFor(row2.id, ['cancelled']);
            const stopped = await s.db.maybe('SELECT * FROM actor_assignments WHERE id = $1', [open.id]);
            assert.strictEqual(stopped.state, 'cancelled', 'the task\'s Stop ends the child it opened');
            const after = await assignments.closeChild(s, owner, open.id, 'succeeded', { spentUsd: 0.001 });
            assert.deepStrictEqual([after.state, after.ended_at], ['cancelled', stopped.ended_at], 'the child\'s late return is not a second end');
            assert.strictEqual((await assignments.closeChild(s, owner, done.id, 'failed')).state, 'succeeded', 'nor is a second close');
            const cancelled = await assignments.cancelTree(s, owner, root2.id);
            assert.deepStrictEqual(cancelled.cancelled, [], 'a later cancel rewrites nothing');
            assert.strictEqual((await s.db.maybe('SELECT state FROM actor_assignments WHERE id = $1', [done.id])).state, 'succeeded');

            // Through the tree's own cancel, and a child opened at the same moment as it: one or the other, never a live child.
            const r3 = await create({ task: 'Cancel while opening', level: 'ask' });
            const row3 = await t.waitFor(r3.json().id, ['running']);
            const root3 = await rootOf(row3.id);
            const [opened] = await Promise.all([
                assignments.openChild(s, { owner, parent: root3, mode: 'consult', taskId: row3.id, state: 'running' }),
                assignments.cancelTree(s, owner, root3.id),
            ]);
            const live = await s.db.many(`SELECT id FROM actor_assignments WHERE root = $1 AND state IN ('queued','running','waiting')`, [root3.id]);
            assert.deepStrictEqual(live, [], `nothing is left open below a cancelled root (${JSON.stringify(opened)})`);
            await t.ctx.engine.cancel(row3.id, owner);
            await t.waitFor(row3.id, ['cancelled']);
            state.hang = false;
        });

        await check('stale-holds: a child an earlier attempt of the task left open holds no money when the task runs again', async () => {
            // The first attempt ran and is over; a process that stopped before its children's ends were written left two
            // of them open: one from this release (it holds what the root had left) and one from the release before it
            // (no budget column, so it reads as "holds everything").
            const r = await create({ task: 'Resumed work', level: 'ask' });
            const row = await t.waitFor(r.json().id);
            const root = await rootOf(row.id);
            await s.db.query(`UPDATE actor_assignments SET state = 'running', ended_at = NULL WHERE id = $1`, [root.id]);
            const kept = await assignments.openChild(s, { owner, parent: root, mode: 'consult', taskId: row.id, state: 'running' });
            assert.ok(kept && kept.id && kept.grant_budget_usd > 0, JSON.stringify(kept));
            const older = await assignments.openChild(s, { owner, parent: root, mode: 'consult', taskId: row.id, state: 'running', grant: { budget_usd: 0 } });
            await s.db.query('UPDATE actor_assignments SET grant_tools = NULL, grant_budget_usd = NULL WHERE id = $1', [older.id]);
            // The task runs again (a resume after the stop); its first hand-off asks for a small part of its budget.
            await store.updateTask(s, row.id, { state: 'queued', finished_at: null });
            let handed = null;
            state.probe = async (args) => { handed = await args.assign({ mode: 'consult', state: 'running', grant: { tools: [], budget_usd: 0.001 } }); };
            try {
                t.ctx.engine.submit(row.id);
                await t.waitFor(row.id, ['succeeded', 'failed', 'cancelled']);
            } finally {
                state.probe = null;
            }
            assert.ok(handed && handed.id, `the resumed task's hand-off is admitted (${JSON.stringify(handed)})`);
            assert.strictEqual(handed.grant_budget_usd, 0.001);
            for (const id of [kept.id, older.id]) {
                const left = await s.db.maybe('SELECT state, ended_at FROM actor_assignments WHERE id = $1', [id]);
                assert.ok(left.state === 'failed' && left.ended_at, `the earlier attempt's open child is ended (${JSON.stringify(left)})`);
            }
        });

        await check('a person\'s task whose tree cannot be read hands nothing on', async () => {
            const original = assignments.ensureForTask;
            let handed = null;
            // The task is created with its root (create.js passes options); the run then cannot read its tree.
            assignments.ensureForTask = async (...a) => (a.length > 3 ? original(...a) : Promise.reject(new Error('the tree is unavailable')));
            state.probe = async (args) => { handed = typeof args.assign === 'function' ? await args.assign({ mode: 'consult', state: 'running', grant: { tools: ['read_page'] } }) : 'no assign at all'; };
            try {
                const r = await create({ task: 'No tree' });
                await t.waitFor(r.json().id);
            } finally {
                assignments.ensureForTask = original;
                state.probe = null;
            }
            assert.ok(handed && handed.code === 'actor.assignment.unavailable', `refused, not run unrecorded (${JSON.stringify(handed)})`);
        });

        await check('a cancel cascades down the tree and stops the tasks below it', async () => {
            state.hang = true;
            const a = await create({ task: 'Long work A' });
            const b = await create({ task: 'Long work B' });
            const aRow = await t.waitFor(a.json().id, ['running']);
            const bRow = await t.waitFor(b.json().id, ['running']);
            const aRoot = await rootOf(aRow.id);
            const child = await assignments.openChild(s, { owner, parent: aRoot, mode: 'work', reply: 'poll', taskId: bRow.id, state: 'running' });
            assert.ok(child && child.id, JSON.stringify(child));
            const grandchild = await assignments.openChild(s, { owner, parent: child, mode: 'consult', reply: 'resume', state: 'queued' });
            assert.ok(grandchild && grandchild.id, JSON.stringify(grandchild));
            const res = await t.get(`/api/v1/assignments/${aRoot.id}/cancel`, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(res.status, 200, res.text);
            const body = res.json();
            assert.ok(contracts.validate('actor.assignment-cancel-result@1', body).valid, JSON.stringify(contracts.validate('actor.assignment-cancel-result@1', body).errors));
            assert.deepStrictEqual(body.cancelled.map((n) => n.id).sort(), [aRoot.id, child.id, grandchild.id].sort());
            for (const node of body.cancelled) assert.strictEqual(node.state, 'cancelled');
            assert.strictEqual((await t.waitFor(aRow.id, ['cancelled'])).state, 'cancelled');
            assert.strictEqual((await t.waitFor(bRow.id, ['cancelled'])).state, 'cancelled', 'the task the child named was stopped too');
            assert.strictEqual((await t.get(`/api/v1/assignments/${aRoot.id}/cancel`, { as: bo, method: 'POST', headers: SAME })).status, 404);
            state.hang = false;
        });

        await check('an existing task gets its root lazily, on the first read', async () => {
            const id = s.newId('tsk');
            await store.insertTask(s, {
                id, requester: owner, via: null, project_id: null, task: 'An older task', mode: 'balanced', agent: null,
                budget_task: 0.01, budget_day: 1, created_at: s.iso(),
            });
            assert.strictEqual(await rootOf(id), null, 'nothing was backfilled');
            const res = await t.get(`/api/v1/tasks/${id}`, { as: ada });
            assert.strictEqual(res.status, 200, res.text);
            const root = await rootOf(id);
            assert.ok(root, 'the read made its root');
            assert.strictEqual(root.origin, 'person');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
