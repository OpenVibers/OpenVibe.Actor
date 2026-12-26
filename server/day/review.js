'use strict';

/**
 * Review the day: one read of what the Actor did on a day, for its person. It joins what the day loop already
 * keeps — the runs of each goal (by lane), the journal's step charges (the receipt of each run), the day's caps and
 * the balance floor — with the decisions of that day: Asks still waiting for the person, and those they answered,
 * declined or let lapse. It only reads; it submits, applies, posts or pays nothing.
 */
const ANSWERABLE = ['running', 'needs_you'];
// Journal text is cleaned where it is read (day.journalPage does the same), so an older row shows no secret.
const { clean } = require('../agent-ui/redact');
const { capsToday } = require('./limit-today');
const usd = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
// The day loop's prompt names the goal and its lane ("Work on this standing goal: <text>\nLane: <lane>. Ask before: ").
// A run the previous release started after migrations/0095 ran (a rollback, or both running while one replaces the
// other) has no lane or goal_text of its own; its prompt still says them, so the review reads them from there, as the
// migration's backfill did for older runs. A prompt that does not say leaves them unknown.
const PROMPT_LANE = '^Work on this standing goal: .*?\\nLane: ([a-z_]+)\\. Ask before: ';
const PROMPT_GOAL = '^Work on this standing goal: (.*?)\\nLane: [a-z_]+\\. Ask before: ';
const fail = (text) => { throw Object.assign(new Error(text), { status: 422, code: 'actor.day.invalid' }); };

function createReview(ctx, day) {
    const { s } = ctx;
    return async function review(owner, requested) {
        const today = new Date(s.now()).toISOString().slice(0, 10);
        const date = requested == null || requested === '' ? today : String(requested);
        // A day that is not a calendar day (2026-13-45, 2026-02-30) is a 422, never a thrown RangeError.
        const at = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + 'T00:00:00Z') : NaN;
        if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== date) fail('Choose a day as YYYY-MM-DD.');
        if (date > today) fail('Choose today or an earlier day.');
        // Reading never creates the person's Actor: someone who never had one gets an empty day.
        day.signedIn(owner);
        const a = await day.get(owner);
        if (!a) return { day: date, today: date === today, runs: [], lanes: [], money: { recorded_usd: 0, spent_usd: 0, cap_usd: null, balance_floor_usd: null },
            minutes: { used: 0, cap: null }, decisions: { waiting: [], decided: [], lapsed: [] } };
        // A run's lane and goal text are what it worked on (kept on the run); a later edit of the goal changes neither,
        // and a run from before they were kept, whose own prompt does not name them, says unknown (null), never today's goal.
        // The day's runs are those it touched: started that day, charged or asked that day, decided on that day, or (today)
        // still open. Each carries what it cost on the day (its journal charges dated that day, UTC) and, apart from it,
        // the whole run's receipt, so a run that crosses midnight is counted on each day for what it spent there.
        const rows = await s.db.many(`SELECT r.task_id,r.goal_id,r.day,r.created_at,r.finished_at,r.active_ms,t.state,
                COALESCE(r.lane,substring(t.task from $5)) AS lane,COALESCE(r.goal_text,substring(t.task from $6)) AS goal_text,
                (SELECT COALESCE(sum(j.cost_usd),0) FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner) AS recorded_usd,
                (SELECT COALESCE(sum(j.cost_usd),0) FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner AND substr(j.created_at,1,10)=$3) AS day_usd,
                (SELECT count(*)::int FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner) AS steps,
                (SELECT j.text FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner AND substr(j.created_at,1,10)<=$3 ORDER BY j.id DESC LIMIT 1) AS last_step
            FROM actor_day_runs r JOIN tasks t ON t.id=r.task_id
            WHERE r.owner=$1 AND r.actor_id=$2 AND r.day<=$3 AND (r.day=$3
                OR EXISTS (SELECT 1 FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner AND substr(j.created_at,1,10)=$3)
                OR EXISTS (SELECT 1 FROM actor_day_asks q WHERE q.task_id=r.task_id AND q.owner=r.owner AND (substr(q.created_at,1,10)=$3 OR substr(q.answered->>'at',1,10)=$3))
                OR ($4 AND r.finished_at IS NULL AND t.state IN ('queued','running','verifying','needs_you')))
            ORDER BY r.created_at,r.task_id`, [owner, a.id, date, date === today, PROMPT_LANE, PROMPT_GOAL]);
        const runs = rows.map((r) => ({ task_id: r.task_id, goal: r.goal_id, goal_text: r.goal_text ?? null, lane: r.lane ?? null, state: r.state,
            started: r.created_at, started_day: r.day, finished: r.finished_at || null, minutes: Math.round(Number(r.active_ms) / 600) / 100,
            steps: r.steps, day_usd: usd(r.day_usd), recorded_usd: usd(r.recorded_usd), outcome: r.last_step ? clean(r.last_step) : null }));
        const lanes = new Map();
        for (const r of runs) {
            const l = lanes.get(r.lane) || { lane: r.lane, runs: 0, succeeded: 0, failed: 0, cancelled: 0, open: 0, recorded_usd: 0 };
            l.runs += 1;
            if (['succeeded', 'failed', 'cancelled'].includes(r.state)) l[r.state] += 1; else l.open += 1;
            l.recorded_usd = usd(l.recorded_usd + r.day_usd);
            lanes.set(r.lane, l);
        }
        const spent = await s.db.maybe(`SELECT COALESCE(sum(usd),0) AS usd,COALESCE(sum(active_ms),0) AS ms
            FROM actor_day_usage WHERE owner=$1 AND actor_id=$2 AND day=$3`, [owner, a.id, date]);
        // The day's decisions: Asks raised that day or decided that day, and (today) every Ask that still waits.
        // An Ask the engine has not armed yet (no remaining_ms) is private, as on the Asks card.
        const asks = await s.db.many(`SELECT q.*,t.state AS task_state,w.status AS wait_status,w.deadline_at,a.enabled,a.active_task FROM actor_day_asks q
            JOIN tasks t ON t.id=q.task_id JOIN actor_waits w ON w.id=q.wait_id JOIN actors a ON a.id=q.actor_id
            WHERE q.owner=$1 AND q.actor_id=$2 AND w.remaining_ms IS NOT NULL
              AND substr(q.created_at,1,10)<=$3 AND (substr(q.created_at,1,10)=$3 OR substr(q.answered->>'at',1,10)=$3
                OR ($4 AND q.answered IS NULL AND t.state IN ('queued','running','verifying','needs_you') AND w.status='waiting'))
            ORDER BY q.created_at,q.id`, [owner, a.id, date, date === today]);
        const decisions = { waiting: [], decided: [], lapsed: [] };
        const nowIso = new Date(s.now()).toISOString();
        for (const q of asks) {
            const view = day.askView(q);
            if (q.answered) decisions.decided.push({ ...view, decided_on: String(q.answered.at || '').slice(0, 10) || null,
                decision: q.answered.decision === 'decline' ? 'declined' : q.kind === 'approve_action' ? 'approved' : 'answered' });
            // Waiting only while it can still be answered (day.answer's rule, the Asks card's too): the Actor is on and on
            // this run, the run is working or needs you, and its wait has neither ended nor expired.
            else if (q.enabled && q.active_task === q.task_id && ANSWERABLE.includes(q.task_state) && q.wait_status === 'waiting'
                && q.deadline_at > nowIso) decisions.waiting.push(view);
            else decisions.lapsed.push(view);
        }
        // What the day cost by its receipts: the journal charges dated that day (a whole run's receipt is on each run).
        const recorded = usd(runs.reduce((n, r) => n + r.day_usd, 0));
        // The limits that held that day: the saved ones, or one the person raised for that day (plan 250), so the day's
        // spend is shown against the limit it was held to.
        const caps = capsToday(a, date);
        return { day: date, today: date === today, runs, lanes: [...lanes.values()],
            money: { recorded_usd: recorded, spent_usd: usd(spent.usd), cap_usd: Number(caps.usd), balance_floor_usd: Number(caps.balance_floor_usd || 0) },
            minutes: { used: Math.round(Number(spent.ms) / 600) / 100, cap: Number(caps.minutes) },
            decisions };
    };
}
module.exports = { createReview };
