'use strict';

/**
 * When an answer's reliability may be shown (plan 258). The counts a check leaves ("4 claims, 4 grounded", "2 sure ·
 * 1 likely") say how well the answer stands on what the tools returned. They mean something only when both are true:
 *
 *   - a check passed: `result.checked` is the checker's record (`by` names it), not `false` (not checked) and not
 *     `by: 'none'` (an answer that waits for its owner's yes: nothing ran, so nothing was checked);
 *   - the run has evidence: at least one tool result in the evidence log (an `E<n>` item with something in it). A
 *     call that failed (`error: true`: an upstream that answered 5xx, a tool that is gone) is in the log too, but it
 *     backs nothing.
 *
 * Otherwise the page says only what happened (checked by whom, or not checked) and shows no reliability label.
 *
 *   reliabilityOf(result) → { checked, evidence, show }
 */

const EV_ID = /^E\d{1,3}$/;

function evidenceCount(result) {
    const list = result && Array.isArray(result.evidence) ? result.evidence : [];
    return list.filter((e) => e && e.error !== true && EV_ID.test(String(e.id)) && String(e.text == null ? '' : e.text).trim()).length;
}

function reliabilityOf(result) {
    const c = result && result.checked;
    const checked = !!(c && typeof c === 'object' && typeof c.by === 'string' && c.by && c.by !== 'none');
    const evidence = evidenceCount(result);
    return { checked, evidence, show: checked && evidence > 0 };
}

module.exports = { reliabilityOf, evidenceCount };
