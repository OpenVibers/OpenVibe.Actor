'use strict';
/**
 * The day cadence (backlog item 69, from the local agent's `agent-day`): a day of runs alternates
 * between lanes instead of bunching on whichever goal came due first, every goal keeps its own
 * `every_minutes` spacing and its schedule window, the day's minutes are capped, and a reflect
 * segment (the local agent's evolve/retro pass) closes every stretch of work — about every three
 * hours of day clock, as agent-day does.
 *
 * Pure and deterministic: every time is passed in, nothing reads the clock, and the input goals
 * are not mutated. The runner in ./index.js still picks due goals itself today; this planner is
 * the policy it can call to choose the next lane and to know when a reflect is due (wiring it
 * into the runner is the remaining step of item 69, with dashboard parity and the approved
 * retrospective loop).
 *
 * Goals are the day's own shape: { id, lane, enabled, everyMinutes, nextDueAtMs, minutes?,
 * schedule? } where `minutes` is the run length to plan (default: the lane's budget minutes
 * from ./lanes, else 20) and `schedule` is the ./schedule window shape ({ days, start, end, zone }).
 */
const { LANES } = require('./lanes');
const schedule = require('./schedule');

const REFLECT_MINUTES = 20;
const DEFAULT_REFLECT_EVERY_MINUTES = 180;
const MINUTE_MS = 60000;
const QUARTER_MS = 15 * MINUTE_MS;
const nextQuarter = (at) => (Math.floor(at / QUARTER_MS) + 1) * QUARTER_MS;

const isOpenDefault = (goal, ms) => schedule.open(goal.schedule, ms);
// Run length in ms, honest to the millisecond: an explicit `minutes` (including a fraction
// like 0.25 = 15 seconds, and including 0 = no work) is the length to plan — never rounded up,
// never clamped to a minute, never silently replaced by the lane budget. Only an absent/
// non-numeric value falls back (lane budget, else 20). Zero-length goals are never picked.
const runMs = (goal) => {
    const raw = goal.minutes;
    const explicit = raw != null && raw !== '' && Number.isFinite(Number(raw));
    const m = explicit ? Number(raw) : ((LANES[goal.lane] && LANES[goal.lane].budget.minutes) || 20);
    return Math.max(0, Math.floor(m * MINUTE_MS));
};
const everyMs = (goal) => {
    const m = Number(goal.everyMinutes);
    return Number.isFinite(m) && m > 0 ? Math.max(1, Math.floor(m * MINUTE_MS)) : 1440 * MINUTE_MS;
};

/** Goals due and in-window at `ms`, most-preferred first: a different lane than the last run wins
 * (alternation), then the earliest due time, then id — so the choice is stable run to run. */
function dueGoals(goals, ms, lastLane, isOpen) {
    const due = (Array.isArray(goals) ? goals : []).filter((g) => g && g.enabled !== false && runMs(g) > 0
        && Number.isFinite(g.nextDueAtMs) && g.nextDueAtMs <= ms && isOpen(g, ms));
    due.sort((a, b) => ((a.lane === lastLane) - (b.lane === lastLane))
        || (a.nextDueAtMs - b.nextDueAtMs)
        || String(a.id).localeCompare(String(b.id)));
    return due;
}
function pickNext(goals, ms, lastLane = null, isOpen = isOpenDefault) {
    return dueGoals(goals, ms, lastLane, isOpen)[0] || null;
}

/**
 * Plan one day from `startMs`: segments in order, each { type: 'run'|'reflect', goalId?, lane?,
 * startMs, endMs, minutes }. Runs wait for their goal's due time (idle gaps are real: a goal is
 * never planned before everyMinutes has passed since its last planned run), never start outside
 * their schedule window, and the whole day fits inside `budgetMinutes`. A reflect is inserted
 * only after new work and once the day clock since the last reflect reaches
 * `reflectEveryMinutes`, including during the final idle. Skip it if it would make
 * otherwise-runnable work miss its window or no longer fit the day.
 */
function planDay({ goals, startMs, budgetMinutes = 1440, reflectEveryMinutes = DEFAULT_REFLECT_EVERY_MINUTES, isOpen = isOpenDefault } = {}) {
    if (!Number.isFinite(startMs)) throw new TypeError('planDay needs a startMs');
    const dayEnd = startMs + Math.max(0, Number(budgetMinutes) || 0) * MINUTE_MS;
    const reflectEveryMs = Math.max(1, Number(reflectEveryMinutes) || DEFAULT_REFLECT_EVERY_MINUTES) * MINUTE_MS;
    // Working copies: planning advances each goal's due time without touching the caller's rows.
    const pool = (Array.isArray(goals) ? goals : []).filter((g) => g && g.enabled !== false && Number.isFinite(g.nextDueAtMs))
        .map((g) => ({ ...g }));
    const segments = [];
    let cursor = startMs;
    let lastLane = null;
    let lastReflectEnd = startMs;
    let workSinceReflect = false;
    const fits = (goal, at) => at + runMs(goal) <= dayEnd;
    // Spacing runs from an actual start, including when a goal missed its earlier due time.
    const advanceRun = ({ goal, at }) => {
        goal.nextDueAtMs = at + everyMs(goal);
        return at + runMs(goal);
    };
    const sameWindow = (goal, before, after) => {
        if (isOpen === isOpenDefault && !goal.schedule) return true;
        for (let t = nextQuarter(before); t < after; t = nextQuarter(t)) {
            if (!isOpen(goal, t)) return false;
        }
        return true; // findNext already checked the actual start itself.
    };
    // Forecast against copies with the same lane re-picking, due clocks and fit checks as
    // the planner. Protect one pending run for each goal that actually would run;
    // don't reserve all its hypothetical future recurrences.
    const projectBatch = (from, pending, original = null) => {
        const jobs = pool.map((goal) => ({ ...goal }));
        const remaining = new Set(pending);
        const projected = new Map();
        let at = from;
        let last = lastLane;
        for (let guard = 0; remaining.size && guard < 10000; guard++) {
            const next = findNext(jobs, at, last);
            if (!next) break;
            const slot = jobs.indexOf(next.goal);
            if (remaining.delete(slot) && (!original || sameWindow(next.goal, original.get(slot), next.at))) {
                projected.set(slot, next.at);
            }
            at = advanceRun(next);
            last = next.goal.lane;
        }
        return projected;
    };
    const placeReflect = (next) => {
        // The clock can trigger a reflection during idle, but only if a run has supplied new work.
        const start = Math.max(cursor, lastReflectEnd + reflectEveryMs);
        const end = start + REFLECT_MINUTES * MINUTE_MS;
        if (!workSinceReflect || end > dayEnd) return false;
        if (next && start > next.at) return false;
        if (next && end > next.at) {
            // The first choice can survive the delay while a later-due job loses its slot.
            // Let the no-reflection forecast decide which pending goals would actually run.
            // Exclude jobs with no possible start so a closed window cannot make the forecast
            // replay every recurrence of an unrelated short job until the end of the day.
            const pending = pool.flatMap((goal, slot) => {
                const earliest = Math.max(next.at, goal.nextDueAtMs);
                return runMs(goal) > 0 && fits(goal, earliest) && findNext([goal], earliest, null) ? [slot] : [];
            });
            const before = projectBatch(next.at, pending);
            if (projectBatch(end, before.keys(), before).size !== before.size) return false;
        }
        segments.push({ type: 'reflect', startMs: start, endMs: end, minutes: REFLECT_MINUTES });
        cursor = lastReflectEnd = end;
        workSinceReflect = false;
        return true;
    };
    // Find the next runnable instant at or after the cursor: eligibility changes only at a due
    // time or when a schedule window opens. Steps land on UTC quarter hours (so a local hour
    // opening is hit exactly, whatever the start offset — review round on #866), due times are
    // jumped to directly, and at any instant the most-preferred goal that FITS before dayEnd
    // wins: a goal too long for the remaining day never stops the planner while a shorter
    // eligible goal still fits.
    const findNext = (jobs, from, previousLane) => {
        let t = from;
        for (let guard = 0; guard < 100000 && t < dayEnd; guard++) {
            const goal = dueGoals(jobs, t, previousLane, isOpen).find((g) => fits(g, t));
            if (goal) return { goal, at: t };
            let next = nextQuarter(t);
            for (const g of jobs) if (g.nextDueAtMs > t && g.nextDueAtMs < next) next = g.nextDueAtMs;
            t = next;
        }
        return null;
    };
    for (let guard = 0; guard < 10000; guard++) {
        if (cursor >= dayEnd) break;
        const found = findNext(pool, cursor, lastLane);
        if (!found) {
            // The final idle may contain one reflection, never one without new work.
            placeReflect();
            break;
        }
        // After a safe reflection, re-pick from the new cursor so a newly eligible
        // alternate lane can take its normal priority.
        if (placeReflect(found)) continue;
        const { goal, at } = found;
        cursor = advanceRun(found);
        segments.push({ type: 'run', goalId: goal.id, lane: goal.lane, startMs: at, endMs: cursor, minutes: (cursor - at) / MINUTE_MS });
        lastLane = goal.lane;
        workSinceReflect = true;
    }
    return segments;
}

module.exports = { planDay, pickNext, REFLECT_MINUTES, DEFAULT_REFLECT_EVERY_MINUTES };
