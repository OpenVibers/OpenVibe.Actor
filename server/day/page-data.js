'use strict';
const tasks = require('../tasks/store');
const taskEvents = require('../../public/js/task-events');
const fail = (text, status = 422, code) => { throw Object.assign(new Error(text), { status, ...(code ? { code } : {}) }); };
// A limit in the units it was saved in: $0.016 stays $0.016 (cents when it has none finer).
const exactUsd = (n) => { const v = Number(n || 0), cents = v.toFixed(2); return '$' + (Number(cents) === v ? cents : String(v)); };
// Why "Do it now" cannot start today, from the first daily limit that stops it.
function limitReason(caps, left) {
    if (left.stop === 'usd') return caps.usd <= 0 ? 'Its money limit is $0 a day, so it cannot start. Raise it under Daily limits.'
        : 'Today’s money limit is reached (' + exactUsd(caps.usd) + '). Raise it under Daily limits, or it starts again after midnight UTC.';
    if (left.stop === 'minutes') return caps.minutes <= 0 ? 'Its time limit is 0 minutes a day, so it cannot start. Raise it under Daily limits.'
        : 'Today’s time limit is reached (' + caps.minutes + ' minutes). Raise it under Daily limits, or it starts again after midnight UTC.';
    if (left.stop === 'runs') return caps.runs === 0 ? 'Its limit is 0 assignments a day, so it cannot start. Raise it under Daily limits.'
        : 'Today’s assignments are used (' + left.runs + ' of ' + caps.runs + '). Raise the limit under Daily limits, or it starts again after midnight UTC.';
    if (left.stop === 'balance') return 'Your account’s spending for today is used, down to the balance it keeps. It can start again after midnight UTC.';
    return null;
}
// What a goal queued with "Do it now" while the Actor works waits for: the assignment in hand, then each goal asked for
// before it, in the order it takes them.
function queuedNotice(ahead) {
    const tail = ', if today’s limits still leave room.';
    if (!ahead.length) return 'Queued: it starts this goal when the assignment it is on now finishes' + tail;
    if (ahead.length === 1) {
        const text = String(ahead[0].text || ''), name = text.length > 60 ? text.slice(0, 59).trimEnd() + '…' : text;
        return 'Queued: after the assignment it is on now, it takes “' + name + '”, which you asked for first, then this goal' + tail;
    }
    return 'Queued: after the assignment it is on now, it takes the ' + ahead.length + ' goals you asked for first, then this goal' + tail;
}
function createPageData(ctx, day) {
    const { s, computers } = ctx;
    // The Actor's open screen, only while Run says it is running for the Actor's current task (AW-02, the same check as a
    // sign-in answer): the screen an Ask names comes from the model, so it could be closed or another task's. The task's
    // screens are tried in turn, the likeliest first: an open sign-in Ask's, the one the task itself opened last, then
    // the newest answered Ask's. The first Run confirms is the one, so an Ask whose screen has closed cannot hide the
    // screen the task opened in its place. Throws (502) when Run cannot be reached.
    async function session(owner) {
        const a = await day.ensure(owner);
        if (!a.enabled || !a.active_task) return null;
        // An unanswered Ask counts only once its wait is armed and still in time: before the engine arms it the Ask is
        // private, and after its wait ends it is no longer the person's to answer.
        const asked = await s.db.many(`SELECT q.session_id,q.answered IS NULL AS open FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id
            WHERE q.task_id=$1 AND q.session_id IS NOT NULL
              AND (q.answered IS NOT NULL OR (w.status='waiting' AND w.remaining_ms IS NOT NULL AND w.deadline_at>$2))
            ORDER BY q.created_at DESC, q.id DESC LIMIT 2`, [a.active_task, s.iso()]);
        const t = await tasks.getTask(s, a.active_task);
        const c = t && await tasks.taskComputer(s, t);
        const ids = new Set([...asked.filter((q) => q.open).map((q) => q.session_id), c && c.session_id, ...asked.filter((q) => !q.open).map((q) => q.session_id)].filter(Boolean));
        for (const id of ids) if (await day.liveScreen(owner, id, a.active_task)) return id;
        return null;
    }
    async function computerCall(owner, action, body, { token = null } = {}) {
        const id = await session(owner);
        if (!id) fail('No computer is open right now.', 409);
        return computers.personSession(owner.slice(5), id, action, body, { token });
    }
    async function computerLog(owner) {
        const a = await day.ensure(owner);
        if (a.computer.kind !== 'openvibe') return {sessions:[],actions:[]};
        const runs = await s.db.many('SELECT task_id FROM actor_day_runs WHERE owner=$1', [owner]);
        const ids = new Set(runs.map(r=>r.task_id));
        const sessions = (await computers.sessionList(owner.slice(5))).filter(r=>ids.has(r.task_id));
        const actions = [];
        for (const row of sessions.slice(0,10)) {
            const h = await computers.personSession(owner.slice(5),row.id,'history');
            for (const action of h.actions || []) if (action.kind === 'control') actions.push(action);
        }
        return {sessions,actions:actions.sort((a,b)=>String(b.at).localeCompare(String(a.at)))};
    }
    async function sites(owner, site) {
        const a = await day.ensure(owner);
        if (a.computer.kind !== 'openvibe') return { sites: [] };
        return computers.profileSites(owner.slice(5), a.id, site);
    }
    /**
     * Who can open the running task, as the sharing system has it now, and its question as the Share sheet titles it.
     * The run starts as the person's default for new runs (createTask), which may be People, Link or Everyone, and the
     * sheet can change it at any time: the page reads it on every render. A lookup that failed, and a run not yet
     * registered (the row lands just after the run starts), give audience null, so the page makes no claim at all.
     */
    async function runShare(taskId) {
        const sharing = ctx.sharing;
        if (!sharing) return { audience: null, title: null };
        const audience = await Promise.resolve().then(() => sharing.audienceOf(taskId)).catch(() => null);
        const about = await Promise.resolve().then(() => sharing.describe(sharing.refOf(taskId))).catch(() => null);
        return { audience: sharing.AUDIENCES.includes(audience) ? audience : null, title: (about && about.title) || null };
    }
    // The plan of the task your Actor works on now: the loop's newest plan event (server/runtime/loop.js planText), read
    // back as the task page reads it. Only the owner's own task; a plan with no steps is no plan.
    async function activePlan(owner, taskId) {
        if (!taskId) return null;
        const row = await s.db.maybe(`SELECT e.body FROM task_events e JOIN tasks t ON t.id=e.task_id
            WHERE e.task_id=$1 AND t.requester=$2 AND e.body->>'step'='plan' ORDER BY e.seq DESC LIMIT 1`, [taskId, owner]);
        const body = row && (typeof row.body === 'string' ? JSON.parse(row.body) : row.body);
        const plan = body && taskEvents.plan(body.text);
        return plan && plan.steps.length ? { task_id: taskId, steps: plan.steps, assumptions: plan.assumptions } : null;
    }
    async function pageData(owner) {
        const a = await day.now(owner);
        const items = await s.db.many(`SELECT g.*, (SELECT count(*)::int FROM actor_day_runs r JOIN tasks t ON t.id=r.task_id WHERE r.goal_id=g.id AND t.state='succeeded') AS successes,
            (SELECT j.text FROM actor_day_journal j WHERE j.goal_id=g.id ORDER BY j.id DESC LIMIT 1) AS last_result
            FROM actor_day_goals g WHERE g.owner=$1 AND g.deleted_at IS NULL ORDER BY g.created_at`, [owner]);
        const messages = await s.db.many('SELECT m.*,t.result AS reply FROM actor_day_messages m LEFT JOIN tasks t ON t.id=m.task_id WHERE m.owner=$1 ORDER BY m.created_at DESC LIMIT 30', [owner]);
        // What the person said that no run has read yet, in the order the next step reads it (startOne, stepMessages).
        const queue = await s.db.many('SELECT id,text,attachments,created_at FROM actor_day_messages WHERE owner=$1 AND task_id IS NULL AND read_at IS NULL ORDER BY created_at, id LIMIT 50', [owner]);
        // The list shows the first 50; the count is all of them, so the page never says fewer are waiting than are.
        const queueTotal = queue.length < 50 ? queue.length : (await s.db.one('SELECT count(*)::int AS n FROM actor_day_messages WHERE owner=$1 AND task_id IS NULL AND read_at IS NULL', [owner])).n;
        const earnings = await s.db.many('SELECT * FROM actor_day_earnings WHERE owner=$1 ORDER BY created_at DESC LIMIT 100', [owner]);
        const weekly = await s.db.many(`SELECT g.lane,COALESCE(sum(u.usd),0) AS usd FROM actor_day_usage u JOIN actor_day_goals g ON g.id=u.goal_id WHERE u.owner=$1 AND u.day >= $2 GROUP BY g.lane`, [owner, new Date(s.now() - 6 * 86400000).toISOString().slice(0, 10)]);
        for (const w of weekly) {
            const count = await s.db.one("SELECT count(*)::int AS n FROM actor_day_runs r JOIN tasks t ON t.id=r.task_id JOIN actor_day_goals g ON g.id=r.goal_id WHERE r.owner=$1 AND r.day >= $2 AND g.lane=$3 AND t.state='succeeded'", [owner, new Date(s.now()-6*86400000).toISOString().slice(0,10), w.lane]);
            w.results = count.n;
        }
        const entries = ctx.models.aiCatalog ? await ctx.models.aiCatalog() || [] : [];
        const activeRun = a.active_task ? await s.db.maybe(`SELECT r.model_override,r.model_switches,COALESCE(g.brain_override,a.brain) AS brain
            FROM actor_day_runs r JOIN actor_day_goals g ON g.id=r.goal_id JOIN actors a ON a.id=r.actor_id WHERE r.task_id=$1 AND r.owner=$2`, [a.active_task, owner]) : null;
        return { avatar_url: a.avatar?.media_id ? await ctx.media.photoUrl(a.avatar.media_id) : null, actor: a, goals: items, messages, queue, queue_total: queueTotal, earnings, weekly, journal: await day.journalPage(owner, '', 100),
            // Today (UTC) by the clock that stamps the journal, so a line written before midnight is not filed by another clock.
            today: new Date(s.now()).toISOString().slice(0, 10), session_id: await session(owner).catch(() => null),
            review: await day.review(owner),
            model_switch_enabled: Boolean(ctx.config.a4ModelSwitch), active_run: activeRun, run_share: a.active_task ? await runShare(a.active_task) : null, plan: await activePlan(owner, a.active_task),
            models: entries.filter(m => a.adult_opt_in || !/uncensored|18\+/i.test(JSON.stringify(m))) };
    }
    // One person's "Do it now" presses are taken one at a time (two tabs, a double click), so each reply's place in the
    // queue is read after the asks before it were written.
    const asking = new Map();
    function doNow(owner, id) {
        const turn = (asking.get(owner) || Promise.resolve()).then(() => askNow(owner, id));
        const tail = turn.then(() => {}, () => {});
        asking.set(owner, tail);
        tail.then(() => { if (asking.get(owner) === tail) asking.delete(owner); });
        return turn;
    }
    async function askNow(owner, id) {
        const a = await day.ensure(owner);
        if (!a.enabled) fail('Resume your Actor first.', 409);
        // No goal named: the one the page shows as Next (the order pick takes them in).
        const goal = id ? (await day.goals(owner)).find(g => g.id === id) : day.queue(await day.goals(owner)).find(g => g.enabled);
        if (!goal || !goal.enabled) fail('Choose an enabled goal.');
        // Already working on this goal (a second press, or a retry whose answer was lost): the same answer as the press
        // that started it, and nothing queued, so the goal never runs a second time behind itself, and the run's own
        // assignment or budget is never read as this press using up a limit.
        const onIt = async () => ({ ...(await day.now(owner)), do_now: { goal: goal.id, started: true, notice: 'Started: it is working on this goal now.' } });
        if (await day.workingOn(a) === goal.id) return onIt();
        // A limit that is used up, or set to zero, is said plainly and nothing is queued: "Do it now" never waits silently
        // for midnight UTC to spend again.
        // The run it is on now counts by what it used: its unused reservation comes back when it ends.
        const left = await day.room(a, a.active_task);
        // Today's limits (left.caps): a limit raised for today is the one it reached (plan 250).
        const reason = left.stop && limitReason(left.caps, left);
        if (reason) fail(reason, 409, 'actor.day.limit_reached');
        const spent = await day.usage(a.id, goal.id, a.active_task);
        if (goal.budget.usd - spent.usd <= 0.000001 || goal.budget.minutes - spent.minutes < 1 / 6) fail(goal.budget.usd <= 0 || goal.budget.minutes <= 0
            ? 'This goal’s daily budget is zero, so it cannot start. Raise its budget first.'
            : 'This goal’s budget for today is used. Raise its budget, or it can work on it again after midnight UTC.', 409, 'actor.day.limit_reached');
        const busy = a.active_task;
        // Its next_due_at is the time of the ask, after every goal asked for before it (a millisecond on when they share
        // one), so pick's order is the order they were asked in, never the order of their ids. A goal already asked for
        // keeps its place: pressing "Do it now" on the Next goal never puts it behind the ones asked for after it. Only
        // the enabled queue counts, so a goal switched off never lends a later ask its own due time.
        if (!goal.do_now) {
            const last = (await day.goals(owner)).filter((g) => g.enabled && g.do_now && g.id !== goal.id).reduce((n, g) => Math.max(n, Date.parse(g.next_due_at) + 1), 0);
            if (!await day.markDoNow(a.id, goal.id, new Date(Math.max(s.now(), last)).toISOString())) return onIt();
        }
        // This person's Actor starts here and now; the answer is what happened, never a guess about the next check.
        const out = await day.startNow(owner);
        const after = await day.now(owner);
        const current = after.active_task ? await day.run(after.active_task) : null;
        const started = Boolean(current && after.active_task !== busy && current.goal_id === goal.id);
        if (started) return { ...after, do_now: { goal: goal.id, started: true, notice: 'Started: it is working on this goal now.' } };
        // Busy with another assignment: it is queued behind the goals asked for before it (pick's order), limits permitting.
        // Only the first in that queue is told it starts when the current assignment finishes.
        if (after.active_task) {
            const asked = day.queue(await day.goals(owner)).filter((g) => g.enabled && g.do_now);
            const ahead = asked.slice(0, Math.max(0, asked.findIndex((g) => g.id === goal.id)));
            return { ...after, do_now: { goal: goal.id, started: false, ahead: ahead.map((g) => g.id), notice: queuedNotice(ahead) } };
        }
        // Idle and it did not start: this press leaves nothing queued (a goal asked for before keeps the place it had),
        // and the reason is said.
        await s.db.query('UPDATE actor_day_goals SET next_due_at=$2,do_now=$3 WHERE id=$1', [goal.id, goal.next_due_at, Boolean(goal.do_now)]);
        const fresh = await day.get(owner);
        const rest = fresh.enabled ? await day.room(fresh) : null;
        const limit = rest && limitReason(rest.caps, rest);
        if (limit) fail(limit, 409, 'actor.day.limit_reached');
        fail('It could not start this goal now' + (out.detail ? ': ' + String(out.detail).replace(/\.?$/, '.') : '.') + (goal.do_now ? ' It keeps its place in the queue; try again in a moment.' : ' Nothing is queued; try again in a moment.'), 409, 'actor.day.not_started');
    }
    async function earn(owner, body) {
        const a = await day.ensure(owner);
        if (!body || body.confirmed !== true || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 500 || !Number.isFinite(body.usd) || body.usd <= 0 || body.usd > 1000000) fail('Describe and confirm the amount you received.');
        return s.db.maybe('INSERT INTO actor_day_earnings(id,actor_id,owner,text,usd,created_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [s.newId('aer'), a.id, owner, body.text.trim(), body.usd, s.iso()]);
    }
    async function stepMessages(taskId, seen = []) {
        const r = await day.run(taskId);
        if (!r) return [];
        // Claimed messages remain readable after a crash until a saved step records their ids.
        return s.tx(async () => {
            const rows = await s.db.many(`SELECT id,text,attachments FROM actor_day_messages
                WHERE actor_id=$1 AND ((task_id IS NULL AND read_at IS NULL) OR (task_id=$2 AND in_prompt=false))
                AND NOT (id=ANY($3::text[])) ORDER BY created_at, id LIMIT 20 FOR UPDATE`, [r.actor_id,taskId,seen]);
            if (rows.length) await s.db.query('UPDATE actor_day_messages SET task_id=$2,read_at=COALESCE(read_at,$3) WHERE id=ANY($1)', [rows.map(m=>m.id),taskId,s.iso()]);
            return rows;
        });
    }
    async function modelChoice(taskId) {
        const r = await day.run(taskId);
        if (!r) return null;
        const subject = r.owner.slice(5);
        const brain = r.model_override || r.brain;
        const prefs = require('../runtime/model-prefs');
        if (brain === 'auto') return prefs.choiceFor(s, r.owner);
        // A saved own:node brain (the picker's Link button) is the person's computer: AI's link, never a node credential.
        if (brain.startsWith('own:')) return { subject, provider: brain === 'own:node' ? 'link' : prefs.credentialProvider(brain.slice(4)), model: null };
        return { subject, model: brain === 'openvibe' ? null : brain };
    }
    const retainDesk = async taskId => Boolean(await s.db.maybe('SELECT id FROM actor_day_asks WHERE task_id=$1 AND session_id IS NOT NULL AND answered IS NULL', [taskId]));
    return { session, computerCall, computerLog, sites, pageData, doNow, earn, retainDesk, modelChoice, stepMessages };
}
module.exports = { createPageData };
