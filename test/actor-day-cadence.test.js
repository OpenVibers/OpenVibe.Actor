'use strict';
/**
 * Item 69 (the local agent's day loop): Actor's per-goal timers say when each goal is due, but
 * nothing ordered the day — runs bunched on one lane and no reflect was ever due. server/day/
 * cadence.js is that policy, pure: alternation between lanes, each goal's spacing and window
 * kept, the day capped, a reflect closing every ~180 minutes of day clock (agent-day's evolve).
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { planDay, pickNext, REFLECT_MINUTES } = require('../server/day/cadence');

const M = 60000;
const T0 = Date.UTC(2026, 0, 5, 8, 0, 0); // Monday 2026-01-05 08:00 UTC
const goal = (over) => ({ id: 'g1', lane: 'brief_me', enabled: true, everyMinutes: 60, nextDueAtMs: T0, ...over });
const lanesOf = (segs) => segs.filter((s) => s.type === 'run').map((s) => s.lane);

(async () => {
    await check('alternation: two due goals trade lanes, never the same lane twice in a row', async () => {
        const goals = [goal({ id: 'a', lane: 'brief_me' }), goal({ id: 'b', lane: 'watch_deals' })];
        const segs = planDay({ goals, startMs: T0, budgetMinutes: 240, reflectEveryMinutes: 100000 });
        const lanes = lanesOf(segs);
        assert.ok(lanes.length >= 4, `several runs planned (${lanes.length})`);
        for (let i = 1; i < lanes.length; i++) assert.notStrictEqual(lanes[i], lanes[i - 1], `adjacent lanes differ at ${i}: ${lanes.join(',')}`);
        assert.deepStrictEqual([...new Set(lanes)].sort(), ['brief_me', 'watch_deals']);
    });

    await check('pickNext: due and in-window only, different lane preferred, id breaks ties', async () => {
        const goals = [goal({ id: 'b', lane: 'watch_deals' }), goal({ id: 'a', lane: 'brief_me' })];
        assert.strictEqual(pickNext(goals, T0, null).id, 'a', 'earliest due, then id');
        assert.strictEqual(pickNext(goals, T0, 'brief_me').id, 'b', 'the other lane wins over the repeat');
        assert.strictEqual(pickNext(goals, T0 - 1, null), null, 'nothing due yet');
        assert.strictEqual(pickNext([goal({ enabled: false })], T0, null), null, 'disabled never runs');
    });

    await check('spacing: a goal is not planned again before everyMinutes passes', async () => {
        const segs = planDay({ goals: [goal({ id: 'a', everyMinutes: 120, minutes: 30 })], startMs: T0, budgetMinutes: 600, reflectEveryMinutes: 100000 });
        assert.deepStrictEqual(segs.filter((s) => s.type === 'run').map((s) => (s.startMs - T0) / M), [0, 120, 240, 360, 480]);
    });

    await check('reflect: one closes every stretch of work, never leads the day', async () => {
        const goals = [goal({ id: 'a', lane: 'brief_me', everyMinutes: 30, minutes: 30 }), goal({ id: 'b', lane: 'watch_deals', everyMinutes: 30, minutes: 30 })];
        const segs = planDay({ goals, startMs: T0, budgetMinutes: 400, reflectEveryMinutes: 90 });
        assert.strictEqual(segs[0].type, 'run', 'no leading reflect');
        const reflects = segs.filter((s) => s.type === 'reflect');
        assert.ok(reflects.length >= 1, 'a reflect is due within the day');
        for (const r of reflects) assert.strictEqual(r.minutes, REFLECT_MINUTES);
        // Between two reflects at least reflectEveryMinutes of day clock pass.
        let lastEnd = T0;
        for (const r of reflects) { assert.ok(r.startMs - lastEnd >= 90 * M || r === reflects[reflects.length - 1], 'reflect spacing'); lastEnd = r.endMs; }
        const total = segs.reduce((n, s) => n + s.minutes, 0);
        assert.ok(total <= 400, `the day cap holds (${total} <= 400)`);
    });

    await check('window: a goal waits for its schedule window to open', async () => {
        const wins = goal({ id: 'w', schedule: { days: [1], start: 9, end: 10, zone: 'UTC' }, everyMinutes: 30, minutes: 15 });
        const segs = planDay({ goals: [wins], startMs: T0, budgetMinutes: 300, reflectEveryMinutes: 100000 });
        assert.ok(segs.length >= 1, 'the windowed goal runs');
        assert.strictEqual(segs[0].startMs, Date.UTC(2026, 0, 5, 9, 0, 0), 'first run at 09:00, not 08:00');
        assert.ok(segs.every((s) => new Date(s.startMs).getUTCHours() >= 9 && new Date(s.startMs).getUTCHours() < 10), 'every segment inside 09:00-10:00 UTC');
    });

    await check('caps and defaults: disabled skipped, explicit minutes honoured, empty day is empty', async () => {
        const segs = planDay({ goals: [goal({ id: 'x', lane: 'no_such_lane', minutes: 0, everyMinutes: 5 }), goal({ id: 'off', enabled: false })], startMs: T0, budgetMinutes: 100, reflectEveryMinutes: 100000 });
        assert.ok(segs.length >= 20 && segs.every((s) => s.goalId === 'x' && s.minutes === 1), `only the enabled goal, explicit 0 minutes planned as 1, never a lane budget (${JSON.stringify(segs.slice(0, 3))})`);
        assert.deepStrictEqual(planDay({ goals: [], startMs: T0 }), [], 'no goals, no segments (and no reflect)');
        assert.deepStrictEqual(planDay({ goals: [goal({ enabled: false })], startMs: T0 }), []);
        const frac = planDay({ goals: [goal({ id: 'f', minutes: 20.9, everyMinutes: 10000 })], startMs: T0, budgetMinutes: 60, reflectEveryMinutes: 100000 });
        assert.strictEqual(frac[0].minutes, 20, 'fractional minutes floor, never round up');
        const absent = planDay({ goals: [goal({ id: 'u', lane: 'no_such_lane', everyMinutes: 10000 })], startMs: T0, budgetMinutes: 60, reflectEveryMinutes: 100000 });
        assert.strictEqual(absent[0].minutes, 20, 'absent minutes still default (20 for an unknown lane)');
    });

    await check('review round: spacing runs from the run, so overdue and window-delayed goals do not repeat too soon', async () => {
        const overdue = planDay({ goals: [goal({ id: 'o', everyMinutes: 60, minutes: 10, nextDueAtMs: T0 - 300 * M })], startMs: T0, budgetMinutes: 300, reflectEveryMinutes: 100000 });
        assert.deepStrictEqual(overdue.filter((s) => s.type === 'run').map((s) => (s.startMs - T0) / M), [0, 60, 120, 180, 240], 'overdue goal spaces from its actual runs');
        const delayed = planDay({ goals: [goal({ id: 'w', everyMinutes: 30, minutes: 15, schedule: { days: [1], start: 9, end: 10, zone: 'UTC' } })], startMs: T0, budgetMinutes: 300, reflectEveryMinutes: 100000 });
        assert.deepStrictEqual(delayed.filter((s) => s.type === 'run').map((s) => (s.startMs - T0) / M), [60, 90], 'window-delayed goal spaces from its windowed runs');
    });

    await check('review round: window openings are hit exactly (UTC and Los Angeles), from any start offset', async () => {
        const utc = planDay({ goals: [goal({ id: 'u', minutes: 15, schedule: { days: [1], start: 9, end: 10, zone: 'UTC' } })], startMs: Date.UTC(2026, 0, 5, 8, 7, 30), budgetMinutes: 300, reflectEveryMinutes: 100000 });
        assert.strictEqual(utc[0].startMs, Date.UTC(2026, 0, 5, 9, 0, 0), 'UTC 09:00 opening hit to the second');
        const la = planDay({ goals: [goal({ id: 'l', minutes: 15, schedule: { days: [1], start: 9, end: 17, zone: 'America/Los_Angeles' } })], startMs: Date.UTC(2026, 0, 5, 16, 30), budgetMinutes: 300, reflectEveryMinutes: 100000 });
        assert.strictEqual(la[0].startMs, Date.UTC(2026, 0, 5, 17, 0, 0), 'Los Angeles 09:00 opening (=17:00Z) hit exactly');
    });

    await check('review round: a goal too long for the remaining day does not stop a shorter eligible one', async () => {
        const segs = planDay({ goals: [
            goal({ id: 'long', lane: 'brief_me', everyMinutes: 100000, minutes: 90 }),
            goal({ id: 'short', lane: 'watch_deals', everyMinutes: 100000, minutes: 10 }),
        ], startMs: T0, budgetMinutes: 60, reflectEveryMinutes: 100000 });
        assert.deepStrictEqual(segs.map((s) => s.goalId), ['short'], `shorter goal runs; the 90-minute goal cannot fit a 60-minute day (${JSON.stringify(segs.map((s) => s.goalId))})`);
    });

    await check('review round: a reflect due during idle goes before the next run and still closes an idle-ended day', async () => {
        const segs = planDay({ goals: [goal({ id: 'a', everyMinutes: 600, minutes: 30 })], startMs: T0, budgetMinutes: 800, reflectEveryMinutes: 90 });
        const runs = segs.filter((s) => s.type === 'run');
        const reflects = segs.filter((s) => s.type === 'reflect');
        assert.ok(runs.length >= 2 && reflects.length >= 1, `idle day still reflects (${JSON.stringify(segs.map((s) => s.type))})`);
        assert.ok(reflects[0].startMs < runs[1].startMs, 'the due reflect precedes the post-idle run');
        const tail = planDay({ goals: [goal({ id: 'a', everyMinutes: 600, minutes: 30 })], startMs: T0, budgetMinutes: 300, reflectEveryMinutes: 90 });
        assert.strictEqual(tail[tail.length - 1].type, 'reflect', 'a reflect falling due in the final idle still closes the day');
    });

    await check('pure: deterministic and the input rows are not mutated', async () => {
        const goals = [goal({ id: 'a' }), goal({ id: 'b', lane: 'watch_deals' })];
        const before = JSON.stringify(goals);
        const one = planDay({ goals, startMs: T0, budgetMinutes: 300 });
        const two = planDay({ goals: JSON.parse(before), startMs: T0, budgetMinutes: 300 });
        assert.deepStrictEqual(one, two);
        assert.strictEqual(JSON.stringify(goals), before, 'caller rows untouched');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
