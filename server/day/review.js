'use strict';

/**
 * Review the day: one read of what the Actor did on a day, for its person. It joins what the day loop already
 * keeps — the runs of each goal (by lane), the journal's step charges (the receipt of each run), the day's caps and
 * the balance floor — with the decisions of that day: Asks still waiting for the person, and those they answered,
 * declined or let lapse. It only reads; it submits, applies, posts or pays nothing.
 */
const LIVE = ['queued', 'running', 'verifying', 'needs_you'];
const usd = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
const fail = (text) => { throw Object.assign(new Error(text), { status: 422, code: 'actor.day.invalid' }); };

function createReview(ctx, day) {
    const { s } = ctx;
    return async function review(owner, requested) {
        const today = new Date(s.now()).toISOString().slice(0, 10);
        const date = requested == null || requested === '' ? today : String(requested);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) fail('Choose a day as YYYY-MM-DD.');
        if (date > today) fail('Choose today or an earlier day.');
        const a = await day.ensure(owner);
        const rows = await s.db.many(`SELECT r.task_id,r.goal_id,r.created_at,r.finished_at,r.active_ms,g.lane,g.text AS goal,t.state,
                (SELECT COALESCE(sum(j.cost_usd),0) FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner) AS recorded_usd,
                (SELECT count(*)::int FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner) AS steps,
                (SELECT j.text FROM actor_day_journal j WHERE j.task_id=r.task_id AND j.owner=r.owner ORDER BY j.id DESC LIMIT 1) AS last_step
            FROM actor_day_runs r JOIN actor_day_goals g ON g.id=r.goal_id JOIN tasks t ON t.id=r.task_id
            WHERE r.owner=$1 AND r.actor_id=$2 AND r.day=$3 ORDER BY r.created_at,r.task_id`, [owner, a.id, date]);
        const runs = rows.map((r) => ({ task_id: r.task_id, goal: r.goal_id, goal_text: r.goal, lane: r.lane, state: r.state,
            started: r.created_at, finished: r.finished_at || null, minutes: Math.round(Number(r.active_ms) / 600) / 100,
            steps: r.steps, recorded_usd: usd(r.recorded_usd), outcome: r.last_step || null }));
        const lanes = new Map();
        for (const r of runs) {
            const l = lanes.get(r.lane) || { lane: r.lane, runs: 0, succeeded: 0, failed: 0, cancelled: 0, open: 0, recorded_usd: 0 };
            l.runs += 1;
            if (['succeeded', 'failed', 'cancelled'].includes(r.state)) l[r.state] += 1; else l.open += 1;
            l.recorded_usd = usd(l.recorded_usd + r.recorded_usd);
            lanes.set(r.lane, l);
        }
        const spent = await s.db.maybe(`SELECT COALESCE(sum(usd),0) AS usd,COALESCE(sum(active_ms),0) AS ms
            FROM actor_day_usage WHERE owner=$1 AND actor_id=$2 AND day=$3`, [owner, a.id, date]);
        const asks = await s.db.many(`SELECT q.*,t.state AS task_state FROM actor_day_asks q JOIN tasks t ON t.id=q.task_id
            WHERE q.owner=$1 AND q.actor_id=$2 AND substr(q.created_at,1,10)=$3 ORDER BY q.created_at,q.id`, [owner, a.id, date]);
        const decisions = { waiting: [], decided: [], lapsed: [] };
        for (const q of asks) {
            const view = day.askView(q);
            if (q.answered) decisions.decided.push({ ...view, decision: q.answered.decision === 'decline' ? 'declined' : q.kind === 'approve_action' ? 'approved' : 'answered' });
            else if (LIVE.includes(q.task_state)) decisions.waiting.push(view);
            else decisions.lapsed.push(view);
        }
        const recorded = usd(runs.reduce((n, r) => n + r.recorded_usd, 0));
        return { day: date, today: date === today, runs, lanes: [...lanes.values()],
            money: { recorded_usd: recorded, spent_usd: usd(spent.usd), cap_usd: Number(a.caps.usd), balance_floor_usd: Number(a.caps.balance_floor_usd || 0) },
            minutes: { used: Math.round(Number(spent.ms) / 600) / 100, cap: Number(a.caps.minutes) },
            decisions };
    };
}
module.exports = { createReview };
