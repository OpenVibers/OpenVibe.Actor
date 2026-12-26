'use strict';

/**
 * Approved routines (plan item 310): the versioned steps a person's Link replays without a model (the Link computer
 * plugin's browser `routine`). Actor keeps every version; the Link checks and runs them.
 *
 *   record(s, { owner, agentId, routine })      keep a version, proposed: it waits for the person
 *   approve(s, { owner, agentId, name, version }) the person approves a proposed version
 *   report(s, { owner, agentId, receipt })       a run's masked receipt: done marks the version worked; a hold is kept
 *   repair(s, { owner, agentId, name, version, step, match })
 *                                                after a not_found or ambiguous stop, the person proposes the next
 *                                                version with only that step's match changed; it waits for approval
 *   list(s, owner, agentId, name)                every version, the current one, and the repair on offer
 *   names(s, owner, agentId)                     the agent's routines, latest first (the Teach tab)
 *
 * Nothing is healed on its own: a stop never changes a routine, and a repair is the person's, anchored to the exact step
 * that stopped (same id, action, input, key, expect, retries and confirm). A version never changes once kept, so an
 * earlier version that worked stays. Only a receipt's hold, step, candidate counts and tries are kept: no input value
 * and no page text.
 */
const crypto = require('crypto');

const MAX_STEPS = 50;
const MAX_CANDIDATES = 4;
const MAX_AND = 4;
const MAX_SELECTOR = 300;
const MAX_INPUTS = 20;
const MAX_EXPECT = 200;
const STEP_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const DOES = ['click', 'fill', 'press'];
const KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Space'];
const REPAIRABLE = ['not_found', 'ambiguous'];
// The only fields a routine and a step may carry: a document is kept and exported whole, so a field Actor does not read
// (a step's `value`, a typed password) is refused, never stored. A step's input names what to type, never the text.
const ROUTINE_KEYS = ['name', 'version', 'origin', 'inputs', 'steps'];
const STEP_KEYS = { click: ['id', 'do', 'match', 'expect', 'retries', 'confirm'], fill: ['id', 'do', 'match', 'input', 'expect', 'retries', 'confirm'], press: ['id', 'do', 'match', 'key', 'expect', 'retries', 'confirm'] };
const HOLDS = ['confirm', 'uncertain', 'not_found', 'ambiguous', 'disabled', 'covered', 'outside_origin', 'left_origin', 'context', 'stopped', 'level', 'expired', 'lost'];

/** The one text form of a value, keys sorted (the Link's canonical JSON): what a version's digest is taken over. */
function canonical(v) {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
    return JSON.stringify(v);
}
const digestOf = (routine) => crypto.createHash('sha256').update(canonical(routine), 'utf8').digest('hex');

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const fail = (error, status = 422) => ({ error, status });

/** A step's match: one to four candidates, each one to four CSS selectors that must fit the same element. → error or null */
function matchError(match) {
    if (!Array.isArray(match) || match.length < 1 || match.length > MAX_CANDIDATES) return `match is one to ${MAX_CANDIDATES} candidates`;
    const ok = match.every((c) => Array.isArray(c) && c.length >= 1 && c.length <= MAX_AND
        && c.every((sel) => typeof sel === 'string' && sel.trim() && sel.length <= MAX_SELECTOR && !sel.includes('\u0000')));
    return ok ? null : `each candidate is one to ${MAX_AND} CSS selectors on the same element`;
}

function httpsOrigin(v) {
    try { const u = new URL(v); return u.protocol === 'https:' && u.origin === v; } catch { return false; }
}

/** A routine as the Link would check it (its origin against the task's own origins is the Link's). → error or null */
function shapeError(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return 'routine is an object';
    const extra = Object.keys(r).find((k) => !ROUTINE_KEYS.includes(k));
    // An empty field name is one too: find() gives "" for it, which is falsy, so only undefined means none was found.
    if (extra !== undefined) return `routine has no field ${JSON.stringify(extra.slice(0, 40))}: only ${ROUTINE_KEYS.join(', ')}`;
    if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 80) return 'routine name is 1 to 80 characters';
    // A name is a segment of its own address (/routines/<name>/<version>): "." and ".." would be read as a path step
    // by every browser and client, so that routine could never be approved or repaired.
    if (r.name === '.' || r.name === '..') return 'routine name is not "." or ".."';
    if (!isInt(r.version, 1, 1000000)) return 'routine version is a whole number from 1';
    if (!httpsOrigin(r.origin)) return 'routine origin is one exact https origin';
    const declared = r.inputs === undefined ? [] : r.inputs;
    if (!Array.isArray(declared) || declared.length > MAX_INPUTS || !declared.every((n) => typeof n === 'string' && STEP_ID.test(n))) return `routine inputs are up to ${MAX_INPUTS} short names`;
    if (!Array.isArray(r.steps) || r.steps.length < 1 || r.steps.length > MAX_STEPS) return `routine steps are 1 to ${MAX_STEPS} steps`;
    const seen = new Set();
    for (const [i, step] of r.steps.entries()) {
        const where = `step ${i + 1}`;
        if (!step || typeof step !== 'object' || typeof step.id !== 'string' || !STEP_ID.test(step.id) || seen.has(step.id)) return `${where}: id is a short name of its own`;
        seen.add(step.id);
        if (!DOES.includes(step.do)) return `${where}: do is click, fill or press`;
        const odd = Object.keys(step).find((k) => !STEP_KEYS[step.do].includes(k));
        if (odd !== undefined) return `${where}: a ${step.do} step has no field ${JSON.stringify(odd.slice(0, 40))}${step.do === 'fill' ? ' (it names its input; the text typed is never kept)' : ''}`;
        if (step.do !== 'press' || 'match' in step) { const e = matchError(step.match); if (e) return `${where}: ${e}`; }
        if (step.do === 'fill' && !declared.includes(step.input)) return `${where}: fill types one of the routine's declared inputs`;
        if (step.do === 'press' && !KEYS.includes(step.key)) return `${where}: key is one the Link may press`;
        const expect = step.expect;
        if (expect === undefined && (step.do !== 'fill' || i === r.steps.length - 1)) return `${where}: expect says what the page shows after it`;
        if (expect !== undefined && !(expect && typeof expect === 'object' && Object.keys(expect).length === 1 && (
            (typeof expect.text === 'string' && expect.text.length > 0 && expect.text.length <= MAX_EXPECT)
            || (typeof expect.url === 'string' && expect.url.startsWith(`${r.origin}/`) && expect.url.length <= 2048)))) return `${where}: expect is {text} or {url} on the routine's origin`;
        if (step.retries !== undefined && !isInt(step.retries, 0, 2)) return `${where}: retries is 0 to 2`;
        if (step.confirm !== undefined && typeof step.confirm !== 'boolean') return `${where}: confirm is true or false`;
    }
    return null;
}

const wire = (row) => ({
    name: row.name, version: Number(row.version), digest: row.digest, state: row.state, routine: row.routine,
    repair_of: row.repair_of == null ? null : Number(row.repair_of), repair_step: row.repair_step || null,
    last_hold: row.last_hold || null, worked: Boolean(row.worked_at), approved_at: row.approved_at || null,
    worked_at: row.worked_at || null, created_at: row.created_at,
});

const versionsOf = (s, owner, agentId, name) => s.db.many('SELECT * FROM actor_routine_versions WHERE owner = $1 AND agent_id = $2 AND name = $3 ORDER BY version DESC', [owner, agentId, name]);
// A number outside what a version can be (a URL's 3000000000) names no version: it is never handed to the integer column.
const versionOf = (s, owner, agentId, name, version) => !isInt(version, 1, 1000000) ? null : s.db.maybe('SELECT * FROM actor_routine_versions WHERE owner = $1 AND agent_id = $2 AND name = $3 AND version = $4', [owner, agentId, name, version]);

// A repair's identity: the version it repairs and the document it makes, whatever number it got. Two of the same repair
// at once meet on it in the index (actor_routine_versions_repair), so the second can never become one more version.
const unversioned = (r) => canonical({ ...r, version: 0 });
const repairKeyOf = (routine) => crypto.createHash('sha256').update(unversioned(routine), 'utf8').digest('hex');

// Kept only while the agent is still the owner's: an agent deleted after the request looked it up gets no version (and the
// insert is not a foreign-key error). Null when the agent is gone, the number is taken or the same repair is kept already:
// the one statement checks both unique indexes, so no read before it can be outrun.
async function insert(s, { owner, agentId, routine, repairOf = null, repairStep = null }) {
    return s.db.maybe(`INSERT INTO actor_routine_versions (id, owner, agent_id, name, version, digest, routine, state, repair_of, repair_step, repair_key, created_at)
        SELECT $1,$2,$3,$4,$5,$6,$7::jsonb,'proposed',$8,$9,$10,$11
        WHERE EXISTS (SELECT 1 FROM actor_agents WHERE id = $3 AND owner = $2)
        ON CONFLICT DO NOTHING RETURNING *`,
    [s.newId('rtv'), owner, agentId, routine.name, routine.version, digestOf(routine), JSON.stringify(routine), repairOf, repairStep, repairOf == null ? null : repairKeyOf(routine), s.iso()]);
}

/** Keep a version, proposed. The same version again is the same row; another document under its number is refused. */
async function record(s, { owner, agentId, routine }) {
    const e = shapeError(routine);
    if (e) return fail(e);
    const copy = JSON.parse(canonical(routine));
    const same = (had) => (!had ? fail('No such agent.', 404) : had.digest === digestOf(copy) ? { row: had, created: false } : fail(`Version ${copy.version} of this routine is kept with other steps: a change is a new version.`, 409));
    const had = await versionOf(s, owner, agentId, copy.name, copy.version);
    if (had) return same(had);
    const made = await insert(s, { owner, agentId, routine: copy });
    if (made) return { row: made, created: true };
    // Kept by a request beside this one between the read and the insert (a retry after a timeout): judged the same way.
    return same(await versionOf(s, owner, agentId, copy.name, copy.version));
}

async function approve(s, { owner, agentId, name, version }) {
    const row = await versionOf(s, owner, agentId, name, version);
    if (!row) return fail('No such routine version.', 404);
    if (row.state !== 'proposed') return fail('This version is already approved.', 409);
    const done = await s.db.maybe("UPDATE actor_routine_versions SET state = 'approved', approved_at = $2 WHERE id = $1 AND state = 'proposed' RETURNING *", [row.id, s.iso()]);
    if (done) return { row: done };
    // Approved by a request beside this one, or gone with its agent meanwhile.
    return (await versionOf(s, owner, agentId, name, version)) ? fail('This version is already approved.', 409) : fail('No such routine version.', 404);
}

/** A run's receipt (the Link's answer): only its state, hold, step, candidate counts and tries are read. */
async function report(s, { owner, agentId, receipt }) {
    const r = receipt && typeof receipt === 'object' ? receipt : {};
    if (typeof r.routine !== 'string' || !isInt(r.version, 1, 1000000) || !['done', 'held'].includes(r.state)) return fail('receipt names its routine, version and state (done or held)');
    const row = await versionOf(s, owner, agentId, r.routine, r.version);
    if (!row) return fail('No such routine version.', 404);
    if (row.state !== 'approved') return fail('Only an approved version runs.', 409);
    if (r.state === 'done') {
        const done = await s.db.maybe('UPDATE actor_routine_versions SET worked_at = $2, last_hold = NULL WHERE id = $1 RETURNING *', [row.id, s.iso()]);
        return done ? { row: done, repair: null } : fail('No such routine version.', 404);
    }
    if (!HOLDS.includes(r.hold) || !row.routine.steps.some((x) => x.id === r.at)) return fail('a held receipt names one of the Link\'s holds and a step of this version');
    const hold = { hold: r.hold, at: r.at, at_time: s.iso() };
    // A count is how many elements a candidate matched, or -1 where the page could not read its selector (the Link's).
    if (Array.isArray(r.counts) && r.counts.length <= MAX_CANDIDATES && r.counts.every((c) => isInt(c, -1, 10000))) hold.counts = r.counts;
    if (isInt(r.tries, 0, 3)) hold.tries = r.tries;
    const held = await s.db.maybe('UPDATE actor_routine_versions SET last_hold = $2::jsonb WHERE id = $1 RETURNING *', [row.id, JSON.stringify(hold)]);
    if (!held) return fail('No such routine version.', 404);
    return { row: held, repair: offer(held, await versionsOf(s, owner, agentId, row.name)) };
}

/**
 * The repair on offer for a version that stopped not_found or ambiguous: the step, its match, and the match an earlier
 * version that worked had for the same step, when it differs (the person may take it, or write their own). Or null.
 */
function offer(row, versions) {
    const h = row && row.last_hold;
    if (!h || !REPAIRABLE.includes(h.hold) || row.state !== 'approved') return null;
    // Only the version in use (the newest approved): a repair of one a later version replaced would bring back its steps.
    const inUse = versions.find((v) => v.state === 'approved');
    if (inUse && Number(inUse.version) !== Number(row.version)) return null;
    const step = row.routine.steps.find((x) => x.id === h.at);
    if (!step || !step.match) return null;
    const earlier = versions.filter((v) => v.worked_at && v.state === 'approved' && Number(v.version) < Number(row.version)).map((v) => ({
        version: Number(v.version), step: v.routine.steps.find((x) => x.id === step.id && x.do === step.do && x.match),
    })).find((v) => v.step && canonical(v.step.match) !== canonical(step.match));
    return {
        version: Number(row.version), step: step.id, hold: h.hold, counts: h.counts || null, match: step.match,
        earlier: earlier ? { version: earlier.version, match: earlier.step.match } : null,
    };
}

/** The person's repair: the next version, only the stopped step's match changed, proposed (never approved here). */
async function repair(s, { owner, agentId, name, version, step, match }) {
    const row = await versionOf(s, owner, agentId, name, version);
    if (!row) return fail('No such routine version.', 404);
    const e = matchError(match);
    if (e) return fail(e);
    const was = row.routine.steps.find((x) => x.id === step);
    const next = JSON.parse(canonical(row.routine));
    next.steps = next.steps.map((x) => (x.id === step ? { ...x, match: JSON.parse(canonical(match)) } : x));
    // The same repair again (a retry after a timeout, a second click) is the version it already made, not one more: also
    // when a run's receipt cleared or moved the stop in the meantime (a late done), so it is looked for before the offer.
    const madeBefore = async () => (await versionsOf(s, owner, agentId, name)).find((v) => Number(v.repair_of) === Number(row.version)
        && v.repair_step === step && unversioned(v.routine) === unversioned(next));
    const change = (made) => ({ step, before: was.match, after: made.routine.steps.find((x) => x.id === step).match });
    const had = was && was.match ? await madeBefore() : null;
    if (had) return { row: had, change: change(had), created: false };
    // Checked again here, after the page or the client last looked: a later version approved meanwhile is the one in use.
    const all = await versionsOf(s, owner, agentId, name);
    const inUse = all.find((v) => v.state === 'approved');
    if (inUse && Number(inUse.version) !== Number(row.version)) return fail(`Version ${Number(inUse.version)} is the one in use now: look again before repairing.`, 409);
    const on = offer(row, all);
    if (!on || on.step !== step) return fail('Only a step that stopped as not found or ambiguous can be repaired.', 409);
    if (canonical(match) === canonical(on.match)) return fail('That is the match the step already has.');
    const top = Number(await s.db.value('SELECT max(version) FROM actor_routine_versions WHERE owner = $1 AND agent_id = $2 AND name = $3', [owner, agentId, name]));
    next.version = top + 1;
    const shape = shapeError(next);
    if (shape) return fail(shape);
    const made = await insert(s, { owner, agentId, routine: next, repairOf: Number(row.version), repairStep: step });
    if (made) return { row: made, change: change(made), created: true };
    // The same repair kept beside this one after its look (two presses at once): that version, not one more. Another
    // version that took the number is refused. Or the agent went meanwhile: then there is nothing to repair.
    const raced = await madeBefore();
    if (raced) return { row: raced, change: change(raced), created: false };
    if (!(await versionOf(s, owner, agentId, name, version))) return fail('No such routine version.', 404);
    return fail('Another version of this routine was just kept: look again before repairing.', 409);
}

/** Every version (newest first), the current one (the newest approved) and the repair on offer for it. */
async function list(s, owner, agentId, name) {
    const versions = await versionsOf(s, owner, agentId, name);
    const current = versions.find((v) => v.state === 'approved') || null;
    return { name, current: current ? Number(current.version) : null, repair: current ? offer(current, versions) : null, versions: versions.map(wire) };
}

/**
 * The names of an agent's routines, the one kept to most lately first, a page at a time (the Teach tab shows ten a page).
 * → { names, more }: more is true when a later page has some.
 */
async function names(s, owner, agentId, { limit = 10, offset = 0 } = {}) {
    const rows = await s.db.many('SELECT name FROM actor_routine_versions WHERE owner = $1 AND agent_id = $2 GROUP BY name ORDER BY max(created_at) DESC, name LIMIT $3 OFFSET $4', [owner, agentId, limit + 1, offset]);
    return { names: rows.slice(0, limit).map((r) => r.name), more: rows.length > limit };
}

/**
 * How many of the agent's routines come before this one in names()' order (kept to most lately first, then by name): its
 * place on the Teach tab, which a new version (a repair) changes. → a count from 0
 */
async function placeOf(s, owner, agentId, name) {
    return Number(await s.db.value(`WITH n AS (SELECT name, max(created_at) AS at FROM actor_routine_versions WHERE owner = $1 AND agent_id = $2 GROUP BY name),
            me AS (SELECT at FROM n WHERE name = $3)
        SELECT count(*) FROM n, me WHERE n.at > me.at OR (n.at = me.at AND n.name < $3)`, [owner, agentId, name])) || 0;
}

module.exports = { record, approve, report, repair, list, names, placeOf, offer, wire, canonical, digestOf, shapeError, matchError, REPAIRABLE };
