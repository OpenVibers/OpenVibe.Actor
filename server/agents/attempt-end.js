'use strict';

/**
 * Why an agent's attempt at a task ended (plan 249, "Preserve task evidence when switching models"). When an agent stops
 * or its answer fails the check on the hand-on path, the engine names that attempt's end in plain words on the task
 * (tasks/engine.js): on its own placement in the explanation, in the stop line, in the hand-off step and in the error.
 *
 *   ofError(err)   → { reason, label } for an agent that stopped (a provider error, a timeout, a refusal …)
 *   ofAnswer(out)  → { reason, label } for an answer that failed its check (blank: no answer)
 *
 * Reasons: `unavailable` (rate limit or outage: retrying elsewhere is safe), `refused` (the provider refused the
 * request), `no_answer` (it answered nothing usable), `failed_check` (an answer that the check turned down) and
 * `error` (anything else, said as it was).
 *
 * Only the reason is named; nothing of an attempt (its answer, its tools' results, the check's words) is passed to
 * another agent. Pure: no database, no clock.
 */

const LABELS = {
    unavailable: 'rate limit or outage',
    refused: 'provider refusal',
    no_answer: 'no answer',
    failed_check: 'failed check',
    error: 'error',
};

const OUTAGE_CODES = new Set(['actor.provider.rate_limited', 'actor.provider.unreachable', 'actor.model.unavailable', 'ai.model_unavailable', 'ai.allowance_spent']);
const OUTAGE_RE = /rate.?limit|too many requests|overloaded|quota|did not answer in time|timed? ?out|could not be reached|temporarily unavailable|service unavailable|bad gateway|ECONNRE(SET|FUSED)|ETIMEDOUT/i;
const REFUSAL_RE = /refus|content[ _-]?(filter|policy|management)|safety (system|policy)|policy violation|flagged/i;
// A refused connection is an outage (the service is down), never the provider refusing the request.
const CONN_REFUSED_RE = /ECONNREFUSED|connection refused|refused (the |to )?connect(ion)?/gi;
const refusalIn = (text) => REFUSAL_RE.test(String(text).replace(CONN_REFUSED_RE, ''));
const NO_ANSWER_RE = /not JSON|without an answer|gave no answer|no answer|empty (answer|reply|response)|blank (answer|reply)/i;

const end = (reason) => ({ reason, label: LABELS[reason] });

/** Why an attempt that threw ended. A refusal is told apart from an outage, so only an outage reads as safe to retry. */
function ofError(err) {
    const code = String((err && err.code) || '');
    const upstream = String((err && err.upstreamCode) || '');
    const status = Number(err && err.status) || 0;
    const message = String((err && err.message) || err || '');
    // A provider that answered with an explicit refusal (agents/adapters.js: OpenAI's Responses `refusal` item).
    if (code === 'actor.provider.refused' || status === 451 || refusalIn(upstream) || (refusalIn(message) && (!status || status === 400 || status === 403))) return end('refused');
    // OpenVibe.AI's own code (ai.allowance_spent, ai.model_unavailable) rides as upstreamCode on the router and Exchange
    // paths (runtime/models.js), under Actor's generic actor.provider.error.
    if (OUTAGE_CODES.has(code) || OUTAGE_CODES.has(upstream) || status === 429 || status >= 500 || OUTAGE_RE.test(message)) return end('unavailable');
    if (code === 'actor.agent.no_answer' || NO_ANSWER_RE.test(message)) return end('no_answer');
    return end('error');
}

/** Why an attempt whose answer the check turned down ended: a blank answer is no answer, the rest a failed check. */
function ofAnswer(out) {
    return String((out && out.text) || '').trim() ? end('failed_check') : end('no_answer');
}

module.exports = { ofError, ofAnswer, LABELS };
