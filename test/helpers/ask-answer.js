'use strict';
// What the resumed model was actually told about one Ask. The answer reaches it as the actor.ask.answered wake event
// (server/day wakePayload, runtime/loop.js resume): a user message holding the event as untrusted data, its payload
// { latest, earlier: [] } with each entry { id, kind, asked, decision, text? }. The check parses that event and matches
// the Ask by id, so the question's own choices (which name the right answer too) never count as the answer having arrived.
const assert = require('assert');

const EVENT = /<untrusted_event type="actor\.ask\.answered"[^>]*>\n([\s\S]*)\n<\/untrusted_event>$/;

// Every answered Ask one wake payload carries: the latest first, then the earlier ones that fit.
const entries = (p) => [p && p.latest, ...(p && Array.isArray(p.earlier) ? p.earlier : [])].filter((x) => x && typeof x === 'object');
// The same payload with each entry passed through `edit` (null drops it); a dropped latest leaves latest null.
function mapEntries(p, edit) {
    const latest = p.latest ? edit(p.latest) : null;
    return { ...p, latest: latest || null, earlier: (Array.isArray(p.earlier) ? p.earlier : []).map(edit).filter(Boolean) };
}

/** The answer ({decision, text}) the stand-in providers received for this Ask, or null. */
function answerSent(requests, askId) {
    for (const r of requests) for (const m of (r && r.body && r.body.messages) || []) {
        if (!m || m.role !== 'user' || typeof m.content !== 'string') continue;
        const ev = EVENT.exec(m.content);
        if (!ev) continue;
        let payload;
        try { payload = JSON.parse(ev[1]); } catch { continue; }
        const a = entries(payload).find((x) => x.id === askId);
        if (a && a.decision) return { decision: a.decision, text: a.text };
    }
    return null;
}

const answeredWith = (requests, askId, text) => { const a = answerSent(requests, askId); return !!a && a.decision === 'answer' && a.text === text; };

/** A copy of the requests with every actor.ask.answered payload rewritten by `edit`. */
function withAnswers(requests, edit) {
    return JSON.parse(JSON.stringify(requests)).map((r) => {
        for (const m of (r && r.body && r.body.messages) || []) {
            if (!m || typeof m.content !== 'string' || !EVENT.test(m.content)) continue;
            m.content = m.content.replace(EVENT, (whole, json) => whole.replace(json, () => JSON.stringify(edit(JSON.parse(json)))));
        }
        return r;
    });
}

/**
 * Assert the resumed model received exactly `text` for this Ask, and that the same check fails on these very requests
 * with the answer changed to `wrong` or with this Ask's answer removed (while `text` still appears elsewhere in them).
 */
function assertAnswerReached(requests, askId, text, wrong) {
    const sent = answerSent(requests, askId);
    assert.ok(sent && sent.decision === 'answer' && sent.text === text, `the answer ${JSON.stringify(text)} reaches the resumed model for ${askId}: ${JSON.stringify(sent)}`);
    const changed = withAnswers(requests, (p) => mapEntries(p, (x) => (x.id === askId ? { ...x, text: wrong } : x)));
    const missing = withAnswers(requests, (p) => mapEntries(p, (x) => (x.id === askId ? null : x)));
    assert.ok(answeredWith(changed, askId, wrong), 'the wrong-answer control did change the recorded answer');
    assert.ok(JSON.stringify(changed).includes(text), `${text} still appears in the wrong-answer requests (the question's choices)`);
    assert.ok(!answeredWith(changed, askId, text), 'a wrong answer fails the check');
    assert.equal(answerSent(missing, askId), null, 'requests without this Ask\'s answer fail the check');
}

module.exports = { answerSent, answeredWith, withAnswers, assertAnswerReached };
