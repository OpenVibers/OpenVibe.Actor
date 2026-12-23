'use strict';

// Plan item 250: a raise of one daily limit, for today only. `limit_today` is { day, usd?, minutes?, quiet? }: the day's
// raised limits and the Asks the person put off until tomorrow. A row from another day counts for nothing. `from` keeps the
// saved limit each raise was given over: once the saved limit is different (from any writer, the previous release's PATCH
// too, which never clears this column), that raise counts for nothing, so a lowered limit holds at once.
const LIMITS = ['usd', 'minutes'];
const MAX = { usd: 1000, minutes: 1440 };
const round = (limit, n) => limit === 'usd' ? Math.round(n * 100) / 100 : Math.round(n);

function today(a, day) {
    const t = a.limit_today;
    return t && typeof t === 'object' && t.day === day ? t : { day };
}

/** The limits that hold today: the saved ones, or a higher one the person allowed for today. */
function capsToday(a, day) {
    const t = today(a, day);
    const caps = { ...a.caps };
    const from = t.from && typeof t.from === 'object' ? t.from : {};
    for (const k of LIMITS) if (Number.isFinite(t[k]) && t[k] > caps[k] && from[k] === caps[k]) caps[k] = Math.min(MAX[k], t[k]);
    return caps;
}

/** Which saved limit is used up today, first money then minutes, or null. */
function used(caps, use) {
    if (caps.usd - use.usd <= 0.000001) return 'usd';
    if (caps.minutes - use.minutes < 1 / 6) return 'minutes';
    return null;
}

/** What the Ask offers: one more day's worth of that same limit, up to its ceiling; null when it cannot rise. */
function offer(a, day, limit) {
    const caps = capsToday(a, day);
    const add = Number(a.caps[limit]);
    if (!(add > 0) || today(a, day).quiet?.includes(limit)) return null;
    const to = round(limit, Math.min(MAX[limit], caps[limit] + add));
    return to > caps[limit] ? { limit, cap: caps[limit], to } : null;
}

/** The next limit_today after the person's answer. */
function answer(a, day, limit, decision, to) {
    const t = { ...today(a, day) };
    if (decision === 'raise') { t[limit] = to; t.from = { ...(t.from || {}), [limit]: a.caps[limit] }; }
    else t.quiet = [...new Set([...(t.quiet || []), limit])];
    return t;
}

module.exports = { LIMITS, MAX, capsToday, used, offer, answer };
