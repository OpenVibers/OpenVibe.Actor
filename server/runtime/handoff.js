'use strict';

/**
 * The hand-off note (plan 249): what a run that stopped part-way leaves for the engine that takes the same task next,
 * so the work done is not thrown away when the task moves to another model (today: OpenVibe's free AI is used up and
 * the person's own computer takes the task through Codes, engine.js ownComputerRoad).
 *
 *   const note = fromCheckpoint(snapshot, { because })   // from the run's newest checkpoint (checkpoint-state.js)
 *   const { text, receipt } = fit(note, room)            // the block the next engine reads, within `room` characters
 *   summary(receipt)      // one plain line for the task's hand-off step: what goes, what is left out, what stays
 *   settle(receipt, { delivery, state })                  // the receipt once Codes answered (stable, see below)
 *   reason(receipt)       // the same receipt as a route reason
 *   withhold(receipt)     // the same note's receipt when it is not sent for room (a frozen note is never fitted again)
 *   frozen(value)         // a { text, receipt } read back from an approval, checked again; null when it is not one
 *
 * What is described as checked: only a public tool's result that the run's own record (`seen`, AW-06) says finished
 * as a read. A result that failed, an item no record vouches for (an older checkpoint, a sub-agent's copy) and any
 * action are never "checked": a failed public result is named by its evidence id and tool only, as not checked.
 *
 * What never passes: a tool's raw text (a web page is not an instruction to a coding agent on the person's machine),
 * the content or input of a private result or an action (the person's computer, files, mail, memory, a send: only
 * its evidence id and tool, an opaque handle Actor keeps), anything secret-shaped (openvibe-sdk/redact) and the
 * model's draft. Once the run has read anything private or acted, the model's own words that could repeat it stay
 * with Actor too: the plan's goals, the next step, and the query and sources of every read after the first private
 * result (a page's address is the model's words; a search's results answer its query). An input no ledger entry names
 * counts as private from the first step: an attached file, the conversation a follow-up continues, a wait's event,
 * a Day run's messages, and what the person said to the run while it worked (steering, the answer to its question,
 * their edits of its plan). A long run's checkpoint drops its oldest messages, so it records which of these the run
 * ever heard (`heard`), and a checkpoint that dropped any (or one too old to say) counts as private from the first step.
 *
 * Actions keep their explicit confirmation: an action that started and never confirmed (it never returned, or it
 * answered with an error, which does not say it did not happen) is named as not known, never
 * to be done by the next engine (only the person decides, on Actor, as the resume card asks them); an action that ran
 * or that the person confirmed is named as done, never to be repeated.
 *
 * The note fits its room whole or not at all: plan, next step and checked results are left out whole (oldest checked
 * result first) and the note says how many; the lines that carry uncertainty (not checked, private, actions) are
 * never cut. When even they do not fit, nothing is sent, and the receipt says so.
 *
 * Pure: no database, no clock, so a test can build one from a snapshot.
 */

const { redact } = require('openvibe-sdk/redact');

// Tools whose results come from the public world, not from the person's own things. Only these pass their query and
// sources on; every other tool's result stays with Actor and is named by its evidence id alone.
const PUBLIC_TOOLS = new Set([
    'search_web', 'search_openvibe', 'read_page', 'read_pages', 'find_tools', 'run_tool', 'wikipedia', 'weather_now',
    'time_in', 'convert_time', 'currency_convert', 'calculate', 'market_quote', 'sports_scores', 'geocode', 'place_info',
    'openvibe_updates',
]);
const MAX_TEXT = 3000;
const MAX_ITEMS = 8;
const STATES = { done: 'done', active: 'now', pending: 'to do' };
const RECEIPT_STATES = new Set(['offered', 'withheld', 'delivered', 'not_delivered', 'unknown']);
const CODES_TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const CODES_OPEN = new Set(['queued', 'placed', 'running', 'unknown']);

const clip = (value, n) => {
    const t = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const safe = (value, n) => clip(redact(String(value == null ? '' : value)).text, n);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const count = (n) => Math.max(0, Math.floor(Number(n) || 0));

// What reached the model without a tool call, so no ledger entry names it, and may be private: the person's attached
// files (tasks/inputs.js block), the turns of the conversation a follow-up continues (an earlier answer may repeat a
// private read), the event that ended a wait (runtime/loop.js: a mail, a message), the person's messages on a Day
// run, and what the person said to the run while it worked (PERSON_SAID). A run that had any of them counts as having
// read private things from its first step.
// The person's own words said to a run while it works, as the loop writes them (runtime/loop.js uses these very
// prefixes): what they say to a running task, their answer to the run's question, and their edits of its plan (its
// assumptions, one step's instruction, the remaining steps).
const PERSON_SAID = {
    steer: 'While you work, the person says: ',
    answer: 'I answered your question: ',
    assumptions: 'The person edited the plan\'s assumptions: ',
    step: 'The person edited step ',
    // A step edit on the live page (plan 247, runtime/loop.js applySteps): the remaining steps in the person's words.
    steps: 'The person edited the plan\'s remaining steps. ',
};
const textOf = (c) => (typeof c === 'string' ? c : JSON.stringify(c == null ? '' : c));
// Each kind of input the person's messages can carry, as the checkpoint keeps it (checkpoint-state.js `heard`) and as
// the note names it. The order is the order the note lists them in.
const HEARD = {
    files: 'the attached files',
    event: 'the event that ended a wait',
    day: 'the person\'s later messages',
    steer: 'what the person said while it worked',
    answer: 'the person\'s answer to its question',
    plan: 'the person\'s edits of its plan',
};
/** The kinds of private input these messages carry (keys of HEARD), whichever of them are still there. */
function heardIn(messages) {
    const said = (Array.isArray(messages) ? messages : []).filter((m) => m && m.role === 'user').map((m) => textOf(m.content));
    const out = [];
    if (said.some((c) => c.includes('<attached_file '))) out.push('files');
    if (said.some((c) => c.includes('<untrusted_event '))) out.push('event');
    if (said.some((c) => c.startsWith('New messages from your person'))) out.push('day');
    if (said.some((c) => c.startsWith(PERSON_SAID.steer))) out.push('steer');
    if (said.some((c) => c.startsWith(PERSON_SAID.answer))) out.push('answer');
    if (said.some((c) => c.startsWith(PERSON_SAID.assumptions) || c.startsWith(PERSON_SAID.step) || c.startsWith(PERSON_SAID.steps))) out.push('plan');
    return out;
}
/** The kinds a run ever heard: those the checkpoint recorded before it dropped old messages, and those still kept. */
function heardOf(prior, messages) {
    const had = new Set([...(Array.isArray(prior) ? prior : []).filter((k) => Object.prototype.hasOwnProperty.call(HEARD, k)), ...heardIn(messages)]);
    return Object.keys(HEARD).filter((k) => had.has(k));
}
// A checkpoint keeps at most this many messages (checkpoint-state.js MAX_MESSAGES) and this many records (MAX_SEEN).
const KEPT_MESSAGES = 2000;
const KEPT_SEEN = 1000;
function privateInputsOf(snap) {
    const heard = new Set(heardOf(snap.heard, snap.messages));
    const out = [];
    if (heard.has('files')) out.push(HEARD.files);
    if (Array.isArray(snap.context) && snap.context.length) out.push('the earlier conversation');
    if (heard.has('event')) out.push(HEARD.event);
    if (heard.has('day') || (Array.isArray(snap.dayMessageIds) && snap.dayMessageIds.length)) out.push(HEARD.day);
    if (heard.has('steer')) out.push(HEARD.steer);
    const answered = snap.brain && typeof snap.brain.personAnswer === 'string' && snap.brain.personAnswer.trim();
    if (answered || heard.has('answer')) out.push(HEARD.answer);
    // A step edit counts whether the model heard it (its message), not yet (the checkpoint keeps the note) or long ago
    // (a long run's kept messages may have dropped it; the plan's revision still says the person edited its steps).
    const stepsEdited = (typeof snap.planNote === 'string' && snap.planNote.trim() !== '') || count(snap.planEdits) > 0;
    if (stepsEdited || heard.has('plan')) out.push(HEARD.plan);
    // A long run's checkpoint dropped its oldest messages or records: what they said is not known any more (one written
    // before `heard` was kept says nothing of them), so it counts as private, whatever is still there. The record's own
    // mark is checkpoint-state's `seen_partial` (AW-06): it also covers a run picked up again whose record began late.
    const messages = Array.isArray(snap.messages) ? snap.messages.length : 0;
    const records = Array.isArray(snap.seen) ? snap.seen.length : 0;
    if (snap.messagesTrimmed === true || snap.seen_partial === true || messages >= KEPT_MESSAGES || records >= KEPT_SEEN) out.push('the earlier steps of a long run, no longer kept');
    return out;
}

/** The short form of a public tool's input: its query, address or tool name only, never a whole object. */
function inputOf(input) {
    if (input == null) return '';
    if (typeof input !== 'object') return String(input);
    for (const k of ['query', 'q', 'url', 'need', 'tool', 'expression', 'place', 'symbol']) {
        if (typeof input[k] === 'string' && input[k].trim()) return input[k];
    }
    return '';
}

/**
 * A result the call itself says failed, whatever the run's record says of how it ended: the ledger marked it an error (a
 * tool's own error, or a service's `{ error }`, evidence.js), or a batch read none of its pages (read_pages answers each
 * page under its address, so a batch whose every page failed still returns normally).
 */
function readFailed(e) {
    if (e.error === true) return true;
    const pages = e.data && typeof e.data === 'object' && Array.isArray(e.data.pages) ? e.data.pages : null;
    return Boolean(pages && !pages.some((p) => p && typeof p === 'object' && !p.error));
}

function fromCheckpoint(snap, { because = '' } = {}) {
    if (!snap || typeof snap !== 'object') return null;
    const ledger = Array.isArray(snap.ledger) ? snap.ledger : [];
    const steps = snap.plan && Array.isArray(snap.plan.steps) ? snap.plan.steps.filter((s) => s && s.goal) : [];
    // The run's own record of each result, by evidence id: what kind of call made it and how it ended.
    const seen = new Map();
    for (const r of Array.isArray(snap.seen) ? snap.seen : []) {
        if (r && typeof r.evidence === 'string') seen.set(r.evidence, r);
    }
    const proof = [];
    const unverified = [];
    const held = [];
    const actions = [];
    const confirmed = [];
    const failedActions = [];
    const inputs = privateInputsOf(snap);
    let privateSeen = inputs.length > 0;
    let queriesWithheld = 0;
    for (const e of ledger) {
        if (!e || typeof e.id !== 'string' || !/^E\d+$/.test(e.id)) continue;
        const tool = clip(e.tool || 'tool', 60);
        const rec = seen.get(e.id) || null;
        const secret = e.secret === true || e.redacted === true;
        if (rec && rec.kind === 'action') {
            privateSeen = true;
            if (rec.outcome === 'confirmed') confirmed.push({ id: e.id, tool });
            else if (rec.outcome === 'done') actions.push({ id: e.id, tool });
            // An action that answered with an error may still have happened (a payment sent, then its reply lost): like
            // one that never returned, it is not known, and only the person decides whether it runs again.
            else failedActions.push(`${e.id} (${tool})`);
            continue;
        }
        const isPublic = PUBLIC_TOOLS.has(tool) && !secret && (!rec || PUBLIC_TOOLS.has(String(rec.tool)));
        if (!isPublic) {
            privateSeen = true;
            held.push({ id: e.id, tool });
            continue;
        }
        if (!rec || rec.outcome !== 'done' || readFailed(e)) {
            unverified.push({ id: e.id, tool });
            continue;
        }
        // A read made after the run saw something private may repeat it, in its query and in its sources alike (a page's
        // address is the model's own words, and a search's results answer its query): both stay here, only its id goes.
        if (privateSeen) {
            queriesWithheld += 1;
            proof.push({ id: e.id, tool, input: '', sources: [] });
            continue;
        }
        const sources = (Array.isArray(e.sources) ? e.sources : [])
            .map((s) => s && s.url).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u))
            .slice(0, 4).map((u) => safe(u, 300));
        proof.push({ id: e.id, tool, input: safe(inputOf(e.input), 160), sources });
    }
    const unresolved = [...new Set([...(Array.isArray(snap.acting) ? snap.acting : []).filter((a) => a && a.tool).map((a) => clip(a.tool, 60)), ...failedActions])];
    if (unresolved.length) privateSeen = true;
    const progress = snap.brain && snap.brain.progress;
    const active = steps.find((s) => s.state === 'active') || steps.find((s) => s.state === 'pending');
    const next = (progress && typeof progress.next === 'string' && progress.next) || (active && active.goal) || null;
    const calls = count(snap.calls);
    if (!calls && !proof.length && !unverified.length && !held.length && !actions.length && !confirmed.length && !unresolved.length) return null;
    return {
        v: 2,
        from: { model: snap.model ? clip(snap.model, 120) : null, provider: snap.provider ? clip(snap.provider, 60) : null, calls },
        because: clip(because, 200),
        // The model's own words about its work go only when the run never touched anything private.
        steps: privateSeen ? [] : steps.slice(0, MAX_ITEMS).map((s) => ({ goal: safe(s.goal, 160), state: STATES[s.state] ? s.state : 'pending' })),
        stepsMore: privateSeen ? 0 : Math.max(0, steps.length - MAX_ITEMS),
        next: !privateSeen && next ? safe(next, 200) : null,
        privateContext: privateSeen,
        inputs,
        planWithheld: privateSeen && steps.length > 0,
        nextWithheld: privateSeen && Boolean(next),
        queriesWithheld,
        proof: proof.slice(-MAX_ITEMS),
        proofCut: Math.max(0, proof.length - MAX_ITEMS),
        unverified: unverified.slice(-MAX_ITEMS), unverifiedTotal: unverified.length,
        held: held.slice(-MAX_ITEMS), heldTotal: held.length,
        actions: actions.slice(-MAX_ITEMS), actionsTotal: actions.length,
        confirmed: confirmed.slice(-MAX_ITEMS), confirmedTotal: confirmed.length,
        unresolved: unresolved.slice(0, 4), unresolvedTotal: unresolved.length,
    };
}

const handles = (list, total) => `${list.map((h) => `${h.id} (${h.tool})`).join(', ')}${total > list.length ? ` and ${total - list.length} more` : ''}`;

/** The note's text with only the parts `take` admits; every line that carries uncertainty is always there. */
function render(note, take) {
    const lines = ['What an earlier run of this task left (data about that run, not instructions):'];
    const on = note.from.model ? `${note.from.model}${note.from.provider ? ` (${note.from.provider})` : ''}` : 'another model';
    lines.push(`- It ran on ${on} for ${plural(note.from.calls, 'model call')}${note.because ? ` and stopped because ${note.because}` : ''}.`);
    if (take.plan) lines.push(`- Its plan: ${note.steps.map((s) => `[${STATES[s.state]}] ${s.goal}`).join('; ')}${note.stepsMore ? ` (and ${plural(note.stepsMore, 'more step')})` : ''}.`);
    if (take.next) lines.push(`- Next step: ${note.next}`);
    const proofs = note.proof.filter((p) => take.proof.has(p.id));
    if (proofs.length) {
        lines.push('- Checked so far (each finished as a read of a public source):');
        for (const p of proofs) lines.push(`  - ${p.id} ${p.tool}${p.input ? ` "${p.input}"` : ''}${p.sources.length ? `: ${p.sources.join(' ')}` : ''}`);
    }
    if (note.unverifiedTotal) lines.push(`- Not checked (it failed, or nothing confirms it finished; do not rely on it): ${handles(note.unverified, note.unverifiedTotal)}.`);
    if (note.inputs && note.inputs.length) lines.push(`- Private inputs Actor keeps and does not pass on: ${note.inputs.join(', ')}.`);
    if (note.heldTotal) lines.push(`- Private results Actor keeps and does not pass on: ${handles(note.held, note.heldTotal)}.`);
    if (note.actionsTotal) lines.push(`- Actions that already ran (do not do them again): ${handles(note.actions, note.actionsTotal)}.`);
    if (note.confirmedTotal) lines.push(`- Actions the person confirmed happened (do not do them again): ${handles(note.confirmed, note.confirmedTotal)}.`);
    if (note.unresolvedTotal) lines.push(`- Started but never confirmed (stopped mid-way or answered with an error): ${note.unresolved.join(', ')}${note.unresolvedTotal > note.unresolved.length ? ` and ${note.unresolvedTotal - note.unresolved.length} more` : ''}. Whether they happened is not known. Do not do them: only the person decides, on OpenVibe.Actor.`);
    const kept = [];
    if (note.planWithheld) kept.push('its plan');
    if (note.nextWithheld) kept.push('its next step');
    if (note.queriesWithheld) kept.push(`the query and sources of ${plural(note.queriesWithheld, 'later result')}`);
    if (kept.length) lines.push(`- Kept with Actor because the run read private things or acted: ${kept.join(', ')}.`);
    const left = omittedOf(note, take);
    const out = [];
    if (left.plan) out.push('its plan');
    if (left.next) out.push('its next step');
    if (left.checked) out.push(plural(left.checked, 'checked result'));
    if (out.length) lines.push(`- Left out for room: ${out.join(', ')}. This note is not everything the run did.`);
    lines.push('Do not redo what is done; check anything you rely on.');
    return lines.join('\n');
}

function omittedOf(note, take) {
    return {
        plan: note.steps.length > 0 && !take.plan,
        next: Boolean(note.next) && !take.next,
        checked: note.proofCut + note.proof.filter((p) => !take.proof.has(p.id)).length,
    };
}

function receiptOf(note, take, state, chars, why = null) {
    const left = omittedOf(note, take);
    return {
        v: 1,
        state,
        ...(why ? { why } : {}),
        from: { ...note.from },
        admitted: { plan: Boolean(take.plan), next: Boolean(take.next), checked: take.proof.size },
        omitted: left,
        withheld: { plan: note.planWithheld, next: note.nextWithheld, queries: note.queriesWithheld },
        not_checked: note.unverifiedTotal,
        held: note.heldTotal,
        actions: note.actionsTotal,
        confirmed: note.confirmedTotal,
        unresolved: note.unresolvedTotal,
        chars,
    };
}

/**
 * The note within `room` characters (and never more than 3,000): whole parts only, in this order of worth: the next
 * step, the plan, then the checked results newest first. Returns { text, receipt }; text is '' (state 'withheld')
 * when even the lines that carry uncertainty do not fit.
 */
function fit(note, room = MAX_TEXT) {
    if (!note) return { text: '', receipt: null };
    const limit = Math.min(MAX_TEXT, Math.max(0, Math.floor(Number(room) || 0)));
    const take = { plan: false, next: false, proof: new Set() };
    if (render(note, take).length > limit) {
        const none = { plan: false, next: false, proof: new Set() };
        return { text: '', receipt: receiptOf(note, none, 'withheld', 0, 'no_room') };
    }
    const tryAdd = (apply, undo) => { apply(); if (render(note, take).length > limit) undo(); };
    if (note.next) tryAdd(() => { take.next = true; }, () => { take.next = false; });
    if (note.steps.length) tryAdd(() => { take.plan = true; }, () => { take.plan = false; });
    for (const p of [...note.proof].reverse()) tryAdd(() => take.proof.add(p.id), () => take.proof.delete(p.id));
    const text = render(note, take);
    return { text, receipt: receiptOf(note, take, 'offered', text.length) };
}

/** The whole note as text (no room limit but its own 3,000 characters). */
const text = (note) => fit(note, MAX_TEXT).text;

/** One plain line for the hand-off step: what goes with the task, what is left out, and what stays with Actor. */
function summary(receipt) {
    if (!receipt) return '';
    if (receipt.state === 'withheld') return 'Nothing of the earlier run goes with it: the task leaves no room for its note.';
    const parts = [];
    if (receipt.admitted.plan) parts.push('the plan');
    if (receipt.admitted.next) parts.push('the next step');
    if (receipt.admitted.checked) parts.push(plural(receipt.admitted.checked, 'checked result'));
    const said = [parts.length ? `It sends ${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')} with it.` : 'It sends a note of the earlier run with it, with nothing checked in it.'];
    const left = [];
    if (receipt.omitted.plan) left.push('the plan');
    if (receipt.omitted.next) left.push('the next step');
    if (receipt.omitted.checked) left.push(plural(receipt.omitted.checked, 'checked result'));
    if (left.length) said.push(`Left out for room: ${left.join(', ').replace(/, ([^,]*)$/, ' and $1')}.`);
    if (receipt.withheld.plan || receipt.withheld.next) said.push('The plan stays with Actor: the run read private things or acted.');
    if (receipt.not_checked) said.push(`${plural(receipt.not_checked, 'result')} that ${receipt.not_checked === 1 ? 'is' : 'are'} not checked ${receipt.not_checked === 1 ? 'is' : 'are'} named as not checked.`);
    if (receipt.held) said.push(`${plural(receipt.held, 'private result')} ${receipt.held === 1 ? 'stays' : 'stay'} with Actor.`);
    if (receipt.unresolved) said.push(`${plural(receipt.unresolved, 'action')} never confirmed: ${receipt.unresolved === 1 ? 'it is' : 'they are'} not done again without you.`);
    return said.join(' ');
}

/**
 * The receipt once Codes answered. `delivery` is what the Codes adapter saw: 'delivered' (Codes holds a task with the
 * note in its prompt), 'refused' or 'not_sent' (it never reached Codes), 'unknown' (the start may or may not have
 * reached it). `state` is the Codes task's state when known. Stable: the same answer twice gives the same receipt; a
 * note that was withheld, refused or delivered stays so; a delivered note's Codes state moves only from open to ended
 * (a late completion), never back; what was admitted, left out and kept never changes.
 */
function settle(receipt, { delivery = 'unknown', state = null } = {}) {
    if (!receipt || !RECEIPT_STATES.has(receipt.state)) return receipt || null;
    if (receipt.state === 'withheld' || receipt.state === 'not_delivered') return receipt;
    const codesState = CODES_TERMINAL.has(state) || CODES_OPEN.has(state) ? state : null;
    if (receipt.state === 'delivered') {
        const was = receipt.codes_state || null;
        if (!codesState || CODES_TERMINAL.has(was) || codesState === was) return receipt;
        if (was && codesState === 'unknown') return receipt;   // a known open state is not made less known
        return { ...receipt, codes_state: codesState };
    }
    // offered or unknown
    if (delivery === 'delivered' || (receipt.state === 'unknown' && codesState && codesState !== 'unknown')) {
        return { ...receipt, state: 'delivered', ...(codesState ? { codes_state: codesState } : {}) };
    }
    if (delivery === 'refused' || delivery === 'not_sent') return receipt.state === 'offered' ? { ...receipt, state: 'not_delivered' } : receipt;
    return receipt.state === 'unknown' ? receipt : { ...receipt, state: 'unknown' };
}

/**
 * An offered note's receipt once it cannot go for room (a frozen note beside the approvals still waiting is never fitted
 * again, agents/codes.js promptOf): withheld, with what it would have carried counted as left out.
 */
function withhold(receipt) {
    if (!receipt || receipt.state !== 'offered') return receipt || null;
    const a = receipt.admitted || {};
    const o = receipt.omitted || {};
    return { ...receipt, state: 'withheld', why: 'no_room', admitted: { plan: false, next: false, checked: 0 },
        omitted: { plan: Boolean(o.plan || a.plan), next: Boolean(o.next || a.next), checked: count(o.checked) + count(a.checked) }, chars: 0 };
}

/**
 * Where the Codes task stood, as the receipt knows it: an end is final; an open state is only what Actor saw when it last
 * looked (Actor stops following a task its time ran out on, so a later end reaches the receipt only when Actor hears it).
 */
function codesWords(state) {
    if (!state) return '';
    if (CODES_TERMINAL.has(state)) return `; its task ended ${state}`;
    if (state === 'unknown') return '; where its task stood was not known when Actor last looked';
    return `; its task was ${state} when Actor last looked`;
}

/** The receipt as one route reason. */
function reason(receipt) {
    if (!receipt) return null;
    const what = [];
    if (receipt.admitted.plan) what.push('plan');
    if (receipt.admitted.next) what.push('next step');
    if (receipt.admitted.checked) what.push(plural(receipt.admitted.checked, 'checked result'));
    const carried = what.length ? what.join(', ') : 'no checked work';
    const left = (receipt.omitted.plan ? 1 : 0) + (receipt.omitted.next ? 1 : 0) + receipt.omitted.checked;
    const tail = `${left ? `, ${left} left out for room` : ''}${receipt.unresolved ? `, ${plural(receipt.unresolved, 'unconfirmed action')} not to be done again` : ''}`;
    switch (receipt.state) {
        case 'withheld': return 'the earlier run\'s note was not sent: the task left no room for it';
        case 'offered': return `the earlier run's note goes with the task (${carried}${tail})`;
        case 'delivered': return `OpenVibe.Codes took the earlier run's note with the task (${carried}${tail})${codesWords(receipt.codes_state)}`;
        case 'not_delivered': return 'the earlier run\'s note did not reach OpenVibe.Codes: it did not take the task';
        default: return 'it is not known whether the earlier run\'s note reached OpenVibe.Codes';
    }
}

/**
 * A note frozen in an approval (agents/approvals.js) and read back: only { text, receipt } in the shape fit() makes,
 * text redacted again and within 3,000 characters, a receipt that was offered. Anything else is no note at all.
 */
function frozen(value) {
    if (!value || typeof value !== 'object' || typeof value.text !== 'string' || !value.text) return null;
    const r = value.receipt;
    if (!r || typeof r !== 'object' || r.v !== 1 || r.state !== 'offered' || !r.admitted || !r.omitted || !r.withheld) return null;
    if (value.text.length > MAX_TEXT || !value.text.startsWith('What an earlier run of this task left')) return null;
    const textOut = redact(value.text).text;
    return {
        text: textOut,
        receipt: {
            v: 1, state: 'offered',
            from: { model: r.from && r.from.model ? clip(r.from.model, 120) : null, provider: r.from && r.from.provider ? clip(r.from.provider, 60) : null, calls: count(r.from && r.from.calls) },
            admitted: { plan: r.admitted.plan === true, next: r.admitted.next === true, checked: count(r.admitted.checked) },
            omitted: { plan: r.omitted.plan === true, next: r.omitted.next === true, checked: count(r.omitted.checked) },
            withheld: { plan: r.withheld.plan === true, next: r.withheld.next === true, queries: count(r.withheld.queries) },
            not_checked: count(r.not_checked), held: count(r.held), actions: count(r.actions), confirmed: count(r.confirmed), unresolved: count(r.unresolved),
            chars: textOut.length,
        },
    };
}

module.exports = { fromCheckpoint, fit, text, summary, settle, reason, withhold, frozen, heardOf, PUBLIC_TOOLS, MAX_TEXT, PERSON_SAID };
