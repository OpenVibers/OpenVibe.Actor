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
        for (const r of reflects) { assert.ok(r.startMs - lastEnd >= 90 * M, 'reflect spacing'); lastEnd = r.endMs; }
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
        assert.deepStrictEqual(segs, [], 'explicit zero minutes schedules no work at all, and disabled goals are skipped');
        assert.deepStrictEqual(planDay({ goals: [], startMs: T0 }), [], 'no goals, no segments (and no reflect)');
        assert.deepStrictEqual(planDay({ goals: [goal({ enabled: false })], startMs: T0 }), []);
        const frac = planDay({ goals: [goal({ id: 'f', minutes: 20.9, everyMinutes: 10000 })], startMs: T0, budgetMinutes: 60, reflectEveryMinutes: 100000 });
        assert.strictEqual(frac[0].minutes, 20.9, 'fractional minutes are honoured to the millisecond, never rounded');
        const absent = planDay({ goals: [goal({ id: 'u', lane: 'no_such_lane', everyMinutes: 10000 })], startMs: T0, budgetMinutes: 60, reflectEveryMinutes: 100000 });
        assert.strictEqual(absent[0].minutes, 20, 'absent minutes still default (20 for an unknown lane)');
        const fifteen = planDay({ goals: [goal({ id: 's', minutes: 0.25, everyMinutes: 0.25 })], startMs: T0, budgetMinutes: 1, reflectEveryMinutes: 100000 });
        assert.deepStrictEqual(fifteen.map((s) => s.startMs - T0), [0, 15000, 30000, 45000], 'a valid 15-second limit stays 15 seconds, not one minute');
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
        assert.ok(reflects[0].startMs >= T0 + 90 * M, 'the idle reflect never starts before its due instant');
        const tail = planDay({ goals: [goal({ id: 'a', everyMinutes: 600, minutes: 30 })], startMs: T0, budgetMinutes: 300, reflectEveryMinutes: 90 });
        assert.strictEqual(tail[tail.length - 1].type, 'reflect', 'a reflect falling due in the final idle still closes the day');
        assert.strictEqual(tail.filter((s) => s.type === 'reflect').length, 1, 'exactly one closing reflect — idle periods never repeat it without new work');
        assert.strictEqual(tail[tail.length - 1].startMs, T0 + 90 * M, 'the closing reflect sits at its due instant');
    });

    await check('review round 2: reflect timing never blocks work and the lane is re-picked after a reflect delay', async () => {
        const segs = planDay({ goals: [
            goal({ id: 'a', lane: 'brief_me', everyMinutes: 30, minutes: 10 }),
            goal({ id: 'b', lane: 'watch_deals', everyMinutes: 100000, minutes: 10, nextDueAtMs: T0 + 100 * M }),
        ], startMs: T0, budgetMinutes: 300, reflectEveryMinutes: 90 });
        const afterReflect = segs[segs.findIndex((s) => s.type === 'reflect') + 1];
        assert.strictEqual(afterReflect.goalId, 'b', `the newly-qualified other lane wins after the reflect, not the stale pick (${JSON.stringify(segs.map((s) => `${s.type}:${s.goalId || ''}`))})`);

        const tight = planDay({ goals: [
            goal({ id: 'a', lane: 'brief_me', everyMinutes: 100000, minutes: 80 }),
            goal({ id: 'b', lane: 'watch_deals', everyMinutes: 100000, minutes: 5 }),
        ], startMs: T0, budgetMinutes: 95, reflectEveryMinutes: 60 });
        assert.deepStrictEqual(tight.map((s) => `${s.type}:${s.goalId || ''}`), ['run:a', 'run:b'], `5-minute work still runs when the 20-minute reflect cannot fit (${JSON.stringify(tight.map((s) => s.type))})`);
    });

    const clocked = (segs, startMs = T0) => segs.map((s) =>
        [s.goalId || s.type, (s.startMs - startMs) / M, s.minutes]);
    const once = (id, minutes, offset = 0, over = {}) => goal({
        id, minutes, nextDueAtMs: T0 + offset * M, everyMinutes: 10000, ...over,
    });

    await check('sparse work: each reflection needs a new run, before another run and in the final idle tail', async () => {
        const opts = { goals: [once('a', 10, 0, { everyMinutes: 600 })], startMs: T0 };
        assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: 700 })), [
            ['a', 0, 10], ['reflect', 180, 20], ['a', 600, 10], ['reflect', 610, 20],
        ]);
        assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: 580 })), [
            ['a', 0, 10], ['reflect', 180, 20],
        ]);
        assert.deepStrictEqual(planDay({ ...opts, goals: [once('zero', 0)], budgetMinutes: 700 }), []);
    });

    await check('post-run reflection: eligible shorter work wins whether a reflection fits alone or not', async () => {
        const opts = { goals: [once('first', 180), once('short', 10, 180),
            once('long alternate', 30, 180, { lane: 'watch_deals' })], startMs: T0 };
        for (const cap of [195, 200, 205, 209]) {
            assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: cap })), [['first', 0, 180], ['short', 180, 10]]);
        }
        assert.deepStrictEqual(clocked(planDay({ ...opts, goals: opts.goals.slice(0, 2), budgetMinutes: 210 })), [
            ['first', 0, 180], ['reflect', 180, 20], ['short', 200, 10],
        ]);
    });

    await check('idle reflection: spare the next run at the day cap; use the true idle slot when both fit', async () => {
        const opts = { goals: [once('first', 10), once('late', 10, 190)], startMs: T0 };
        assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: 205 })), [['first', 0, 10], ['late', 190, 10]]);
        assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: 210 })), [
            ['first', 0, 10], ['reflect', 180, 20], ['late', 200, 10],
        ]);
        assert.deepStrictEqual(clocked(planDay({ ...opts, goals: [once('first', 10), once('late', 10, 210)], budgetMinutes: 220 })), [
            ['first', 0, 10], ['reflect', 180, 20], ['late', 210, 10],
        ]);
    });

    await check('a due reflection leaves a closing work window intact, during idle and after a run', async () => {
        const window = { days: [1], start: 9, end: 10, zone: 'UTC' };
        const later = once('outside window', 5, 130, { lane: 'watch_deals' });
        for (const [firstDuration, reflectEveryMinutes, earlyEnd] of [[10, 105, 115], [105, 105, 115], [10, 100, 115]]) {
            const goals = [once('first', firstDuration), once('closing window', 5, 110, { schedule: window }), later];
            assert.deepStrictEqual(clocked(planDay({ goals, startMs: T0, budgetMinutes: 175, reflectEveryMinutes })), [
                ['first', 0, firstDuration], ['closing window', 110, 5], ['reflect', earlyEnd, 20], ['outside window', 135, 5],
            ]);
        }
        assert.deepStrictEqual(clocked(planDay({ goals: [once('first', 10), once('still open', 5, 110, { schedule: window })],
            startMs: T0, budgetMinutes: 150, reflectEveryMinutes: 99 })), [
            ['first', 0, 10], ['reflect', 99, 20], ['still open', 119, 5],
        ], 'the window limits the start, not the finish, as before');
    });

    await check('lane preference is recomputed once the optional reflection and work both fit', async () => {
        const goals = [once('first', 180), once('same', 5, 180), once('other', 5, 190, { lane: 'watch_deals' })];
        assert.deepStrictEqual(clocked(planDay({ goals, startMs: T0, budgetMinutes: 210 })), [
            ['first', 0, 180], ['reflect', 180, 20], ['other', 200, 5], ['same', 205, 5],
        ]);
        const alternateLastSlot = [goals[0], goals[1], { ...goals[2], minutes: 8 }];
        assert.deepStrictEqual(clocked(planDay({ goals: alternateLastSlot, startMs: T0, budgetMinutes: 210 })), [
            ['first', 0, 180], ['same', 180, 5], ['other', 190, 8],
        ], 'a re-pick cannot consume the original short goal’s last slot');
        const closingSlot = [once('first', 10),
            once('same', 5, 96, { schedule: { days: [1], start: 9, end: 10, zone: 'UTC' } }),
            once('other', 11, 105, { lane: 'watch_deals' })];
        assert.deepStrictEqual(clocked(planDay({ goals: closingSlot, startMs: T0, budgetMinutes: 140, reflectEveryMinutes: 90 })), [
            ['first', 0, 10], ['same', 96, 5], ['reflect', 101, 20], ['other', 121, 11],
        ], 'the alternate would otherwise push the original goal past 10:00');
    });

    for (const zone of ['UTC', 'America/Los_Angeles']) {
        const startMs = Date.UTC(2026, 0, 5, zone === 'UTC' ? 8 : 16);
        const at = (id, minutes, offset, over) => once(id, minutes, 0, {
            nextDueAtMs: startMs + offset * M, ...over,
        });
        for (const idle of [false, true]) {
            const when = idle ? 'during idle' : 'after a run';
            await check(`reflection preserves the whole eligible batch at the day cap ${when} in ${zone}`, async () => {
                const due = idle ? 190 : 180;
                const first = idle ? 10 : 180;
                const goals = [at('first', first, 0), at('alternate', 5, due, { lane: 'watch_deals' }),
                    at('second', 10, due)];
                const opts = { goals, startMs, budgetMinutes: 210 };
                assert.deepStrictEqual(clocked(planDay(opts), startMs), [
                    ['first', 0, first], ['alternate', due, 5], ['second', due + 5, 10],
                ]);
                assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: 215 }), startMs), [
                    ['first', 0, first], ['reflect', 180, 20], ['alternate', 200, 5], ['second', 205, 10],
                ]);
            });

            await check(`reflection preserves the whole eligible batch at a closing window ${when} in ${zone}`, async () => {
                const close = { days: [1], start: 9, end: 10, zone };
                const due = idle ? 110 : 100;
                const first = idle ? 10 : 100;
                const goals = [at('first', first, 0), at('alternate', 5, due, { lane: 'watch_deals' }),
                    at('second', 5, due, { schedule: close })];
                const opts = { goals, startMs, budgetMinutes: 155, reflectEveryMinutes: 100 };
                assert.deepStrictEqual(clocked(planDay(opts), startMs), [
                    ['first', 0, first], ['alternate', due, 5], ['second', due + 5, 5], ['reflect', due + 10, 20],
                ]);
                const longer = { ...goals[2], schedule: { ...close, end: 11 } };
                assert.deepStrictEqual(clocked(planDay({ ...opts, goals: [...goals.slice(0, 2), longer] }), startMs), [
                    ['first', 0, first], ['reflect', 100, 20], ['alternate', 120, 5], ['second', 125, 5],
                ]);
            });
        }
    }

    for (const zone of ['UTC', 'America/Los_Angeles']) {
        const startMs = Date.UTC(2026, 0, 5, zone === 'UTC' ? 8 : 16);
        const at = (id, minutes, offset, over = {}) => once(id, minutes, 0, {
            nextDueAtMs: startMs + offset * M, ...over,
        });
        for (const firstMinutes of [100, 10]) {
            const when = firstMinutes === 100 ? 'after a run' : 'during idle';
            await check(`reflection preserves a staggered second run at the cap ${when} in ${zone}`, async () => {
                const goals = [at('first', firstMinutes, 0), at('alternate', 5, 100, { lane: 'watch_deals' }),
                    at('second', 8, 106)];
                const opts = { goals, startMs, budgetMinutes: 132, reflectEveryMinutes: 100 };
                assert.deepStrictEqual(clocked(planDay(opts), startMs), [
                    ['first', 0, firstMinutes], ['alternate', 100, 5], ['second', 106, 8],
                ], 'both runs must survive; the later one is not due at the first choice');
                const repick = [goals[0], at('same', 5, 100), at('alternate', 8, 106, { lane: 'watch_deals' })];
                assert.deepStrictEqual(clocked(planDay({ ...opts, goals: repick, budgetMinutes: 133 }), startMs), [
                    ['first', 0, firstMinutes], ['reflect', 100, 20], ['alternate', 120, 8], ['same', 128, 5],
                ], 'when all fit, the newly due different lane wins the re-pick');
            });

            await check(`reflection preserves a staggered closing window ${when} in ${zone}`, async () => {
                const schedule = { days: [1], start: 9, end: 10, zone };
                const goals = [at('first', firstMinutes, 0), at('alternate', 5, 100, { lane: 'watch_deals' }),
                    at('closing', 5, 106, { schedule })];
                const opts = { goals, startMs, budgetMinutes: 155, reflectEveryMinutes: 100 };
                assert.deepStrictEqual(clocked(planDay(opts), startMs), [
                    ['first', 0, firstMinutes], ['alternate', 100, 5], ['closing', 106, 5], ['reflect', 111, 20],
                ], 'the later goal gets its current window, even if a reflection would fit within the day cap');
                assert.deepStrictEqual(clocked(planDay({ ...opts, goals: [...goals.slice(0, 2),
                    { ...goals[2], schedule: { ...schedule, end: 11 } }] }), startMs), [
                    ['first', 0, firstMinutes], ['reflect', 100, 20], ['alternate', 120, 5], ['closing', 125, 5],
                ], 'an open window allows the reflection and both runs');
            });
        }
    }

    await check('a newly eligible alternate may re-pick, but cannot consume the second pending run', async () => {
        const goals = [once('first', 180), once('a', 5, 180), once('b', 5, 180),
            once('new alternate', 5, 190, { lane: 'watch_deals' })];
        const opts = { goals, startMs: T0, budgetMinutes: 214 };
        assert.deepStrictEqual(clocked(planDay(opts)), [
            ['first', 0, 180], ['a', 180, 5], ['b', 185, 5], ['new alternate', 190, 5],
        ]);
        assert.deepStrictEqual(clocked(planDay({ ...opts, budgetMinutes: 215 })), [
            ['first', 0, 180], ['reflect', 180, 20], ['new alternate', 200, 5], ['a', 205, 5], ['b', 210, 5],
        ]);
    });

    await check('a reflection cannot drop a third eligible job', async () => {
        const tight = [once('first', 180), once('a', 5, 180, { lane: 'watch_deals' }),
            once('b', 5, 180), once('c', 10, 180, { lane: 'watch_deals' })];
        assert.deepStrictEqual(clocked(planDay({ goals: tight, startMs: T0, budgetMinutes: 213 })), [
            ['first', 0, 180], ['a', 180, 5], ['b', 185, 5], ['c', 190, 10],
        ]);

    });

    await check('a later window does not replace this closing window', async () => {
        const nextMorning = { days: [1, 2], start: 9, end: 10, zone: 'UTC' };
        const starts = [once('first', 100), once('a', 5, 100, { lane: 'watch_deals' }),
            once('b', 5, 100, { schedule: nextMorning })];
        const input = JSON.stringify(starts);
        assert.deepStrictEqual(clocked(planDay({ goals: starts, startMs: T0, budgetMinutes: 1565, reflectEveryMinutes: 100 })), [
            ['first', 0, 100], ['a', 100, 5], ['b', 105, 5], ['reflect', 110, 20],
        ]);
        assert.strictEqual(JSON.stringify(starts), input);
    });

    await check('a goal the baseline cannot schedule does not block otherwise safe reflection', async () => {
        const goals = [once('first', 180), once('alternate', 25, 180, { lane: 'watch_deals' }), once('long', 40, 180)];
        assert.deepStrictEqual(clocked(planDay({ goals, startMs: T0, budgetMinutes: 225 })), [
            ['first', 0, 180], ['reflect', 180, 20], ['alternate', 200, 25],
        ]);
    });

    await check('Los Angeles DST: missing spring hour does not run, and the fall hour repeats with real spacing', async () => {
        const spring = Date.UTC(2026, 2, 8, 9, 47);
        const fall = Date.UTC(2026, 10, 1, 7, 47);
        const la = (start, end) => ({ days: [0], start, end, zone: 'America/Los_Angeles' });
        const inputs = { budgetMinutes: 120, reflectEveryMinutes: 10000 };
        assert.deepStrictEqual(planDay({ ...inputs, startMs: spring, goals: [goal({ minutes: 10, schedule: la(2, 3) })] }), []);
        assert.deepStrictEqual(clocked(planDay({ ...inputs, startMs: spring,
            goals: [goal({ minutes: 10, schedule: la(3, 4), everyMinutes: 10000 })] }), spring), [['g1', 13, 10]]);
        assert.deepStrictEqual(clocked(planDay({ ...inputs, startMs: fall,
            goals: [goal({ minutes: 10, schedule: la(1, 2) })] }), fall), [['g1', 13, 10], ['g1', 73, 10]]);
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
