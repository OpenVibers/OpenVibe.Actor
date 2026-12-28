'use strict';
/**
 * A turn's receipt calls (models.js noteReceipt, tasks/engine.js receiptOf), bounded without losing evidence (plan 249).
 *
 * A long run keeps at most MAX_RECEIPT_CALLS entries. Past that, the oldest call is folded into a running total for its
 * rung, provider and model (an entry with `folded: true` and `calls`, at the front of the list in the order each was
 * first folded), instead of being dropped. So the model a long run started on stays on its receipt, and the totals and
 * the spend by rung still count every call. At most MAX_FOLDED totals name a model; any more models are folded into one
 * total per rung that names none, so the list stays bounded whatever the models are called. The newest answered call that
 * was folded and named a model is kept apart from the totals, on the list as `latestFolded` (its rung, provider and
 * model, one entry whatever the run's length): calls fold oldest first, so each fold of such a call replaces it. So when
 * no kept call names a model (a long tail of calls on the person's computer) the receipt still names the model of the
 * newest call that named one, also when that model was folded into a total that names none.
 */
const MAX_RECEIPT_CALLS = 500;
const MAX_FOLDED = 50;

// A call that threw (models.js noteFailed, `failed: true`) folds only with failed calls: its total stays failed, so the
// receipt's totals (engine.js receiptOf) count it no more folded than one by one.
const same = (a, b) => a.rung === b.rung && (a.provider || null) === (b.provider || null) && (a.model || '') === (b.model || '') && !!a.failed === !!b.failed;
const failedMark = (c) => (c && c.failed ? { failed: true } : {});

/** How many calls the list stands for: a folded total counts its calls. It only grows, so it marks what was written. */
function callCount(list) {
    let n = 0;
    for (const c of list || []) n += c && c.folded ? Math.max(0, Number(c.calls) || 0) : 1;
    return n;
}

/** Note one call on the list; past the bound, fold the oldest call into its running total. */
function noteCall(list, entry, { max = MAX_RECEIPT_CALLS, maxFolded = MAX_FOLDED } = {}) {
    list.push(entry);
    while (list.length > max) {
        let k = 0;
        while (k < list.length && list[k] && list[k].folded) k++;
        if (k >= list.length - 1) break;
        const [c] = list.splice(k, 1);
        if (!c) continue;
        const folded = list.slice(0, k);
        let into = folded.find((f) => same(f, c));
        if (!into && k >= maxFolded) {
            const rest = { rung: c.rung, provider: null, model: '', ...failedMark(c) };
            into = folded.find((f) => same(f, rest));
            if (!into) { into = { ...rest, tokens: 0, usd: 0, ms: 0, calls: 0, folded: true }; list.splice(k, 0, into); }
        }
        if (!into) { into = { rung: c.rung, provider: c.provider || null, model: c.model || '', ...failedMark(c), tokens: 0, usd: 0, ms: 0, calls: 0, folded: true }; list.splice(k, 0, into); }
        into.tokens += Number(c.tokens) || 0;
        into.usd += Number(c.usd) || 0;
        into.ms += Number(c.ms) || 0;
        into.calls += 1;
        if (c.model && !c.failed) list.latestFolded = { rung: c.rung, provider: c.provider || null, model: c.model };
    }
    return list;
}

module.exports = { noteCall, callCount, MAX_RECEIPT_CALLS, MAX_FOLDED };
