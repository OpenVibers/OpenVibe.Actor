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

const isOpenDefault = (goal, ms) => schedule.open(goal.schedule, ms);
const runMinutes = (goal) => {
    // An explicit `minutes` (including 0) is the run length to plan, floored — never rounded up
    // and never silently replaced by the lane budget. Only an absent/non-numeric value falls back
    // (lane budget, else 20), and the result is at least one minute (review round on #866).
    const raw = goal.minutes;
    const explicit = raw != null && raw !== '' && Number.isFinite(Number(raw));
    const m = explicit ? Number(raw) : ((LANES[goal.lane] && LANES[goal.lane].budget.minutes) || 20);
    return Math.max(1, Math.floor(m));
};
const everyMs = (goal) => Math.max(1, Number(goal.everyMinutes) || 1440) * MINUTE_MS;

/** Goals due and in-window at `ms`, most-preferred first: a different lane than the last run wins
 * (alternation), then the earliest due time, then id — so the choice is stable run to run. */
function dueGoals(goals, ms, lastLane, isOpen) {
    const due = (Array.isArray(goals) ? goals : []).filter((g) => g && g.enabled !== false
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
 * once at least one run has happened and the day clock since the last reflect reaches
 * `reflectEveryMinutes`; a final reflect closes the day on the same condition.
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
    let runs = 0;
    const reflectDueAt = (ms) => runs > 0 && ms - lastReflectEnd >= reflectEveryMs;
    const placeReflect = () => {
        if (cursor + REFLECT_MINUTES * MINUTE_MS > dayEnd) return false;
        segments.push({ type: 'reflect', startMs: cursor, endMs: cursor + REFLECT_MINUTES * MINUTE_MS, minutes: REFLECT_MINUTES });
        cursor += REFLECT_MINUTES * MINUTE_MS;
        lastReflectEnd = cursor;
        return true;
    };
    const fits = (goal, at) => at + runMinutes(goal) * MINUTE_MS <= dayEnd;
    // Find the next runnable instant at or after the cursor: eligibility changes only at a due
    // time or when a schedule window opens. Steps land on UTC quarter hours (so a local hour
    // opening is hit exactly, whatever the start offset — review round on #866), due times are
    // jumped to directly, and at any instant the most-preferred goal that FITS before dayEnd
    // wins: a goal too long for the remaining day never stops the planner while a shorter
    // eligible goal still fits.
    const findNext = () => {
        let t = cursor;
        for (let guard = 0; guard < 100000 && t < dayEnd; guard++) {
            const goal = dueGoals(pool, t, lastLane, isOpen).find((g) => fits(g, t));
            if (goal) return { goal, at: t };
            const quarter = 15 * MINUTE_MS;
            let next = (Math.floor(t / quarter) + 1) * quarter;
            for (const g of pool) if (g.nextDueAtMs > t && g.nextDueAtMs < next) next = g.nextDueAtMs;
            t = next;
        }
        return null;
    };
    for (let guard = 0; guard < 10000; guard++) {
        if (cursor >= dayEnd) break;
        const found = findNext();
        if (!found) {
            // Idle to dayEnd: a reflect that fell due during the idle still closes the day
            // (placed at the cursor, where the work actually stopped — review round on #866).
            if (reflectDueAt(dayEnd)) placeReflect();
            break;
        }
        let { goal, at } = found;
        const minutes = runMinutes(goal);
        // A reflect due by this run's start goes BEFORE the run — after an idle stretch or a
        // long previous job the stretch must not end with yet another run first.
        if (reflectDueAt(at)) {
            placeReflect();
            at = Math.max(at, cursor);
            if (!isOpen(goal, at) || !fits(goal, at)) continue;
        }
        segments.push({ type: 'run', goalId: goal.id, lane: goal.lane, startMs: at, endMs: at + minutes * MINUTE_MS, minutes });
        // Spacing runs from the run itself, not the old due time: an overdue or window-delayed
        // goal must not be immediately re-pickable (review round on #866).
        goal.nextDueAtMs = at + everyMs(goal);
        cursor = at + minutes * MINUTE_MS;
        lastLane = goal.lane;
        runs++;
        if (reflectDueAt(cursor) && !placeReflect()) break;
    }
    return segments;
}

module.exports = { planDay, pickNext, REFLECT_MINUTES, DEFAULT_REFLECT_EVERY_MINUTES };
