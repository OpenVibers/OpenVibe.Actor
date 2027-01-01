'use strict';

/**
 * Memory (Actor v2, stage V2-6): the person's own notes and their personal agents' notes, in one table
 * (actor_agent_memory, extended by migrations/0017_actor_memories.sql).
 *
 * What makes a memory active is the security rule, not the model's word:
 *   - only the person's own words, written or said in a run that read nothing outside Actor, make a memory `active`;
 *   - anything the agent infers from a page, a tool result or a file is `suggested` and does nothing until the person
 *     accepts it on /memory;
 *   - a secret (key, token, password, card number, one-time code), anything about how a person looks, and an
 *     instruction that would widen the agent's permissions or budget are refused when the memory is written.
 *
 * `recall` reads only active memories, scores them by word overlap and recency (no embeddings yet), returns at most
 * eight and records that it used them. There is one store; nothing here keeps a second copy.
 */


const KINDS = Object.freeze(['fact', 'preference', 'instruction']);
const STATUSES = Object.freeze(['active', 'suggested', 'archived']);
const SOURCES = Object.freeze(['person', 'agent']);
const MAX_TEXT = 500;
const MAX_PER_AGENT = 50;
const MAX_PER_PERSON = 500;
const MAX_RECALL = 8;
const MEM_ID = /^mem_[0-9A-HJKMNP-TV-Z]{26}$/;
const OWNER = /^user:usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
// Match the person's words across scripts and equivalent accent encodings; stored text stays intact.
const words = (s) => norm(s).toLowerCase().normalize('NFC').split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length > 1);
// A crude stem so "units"/"unit", "prefers"/"prefer" and "metrics"/"metric" meet.
const stem = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

// Credentials from the redaction the code already uses (OpenVibe.Codes harness/events.js), plus the card and one-time
// code shapes a person may paste by accident. A memory is never the place for one.
const SECRET_PATTERNS = [
    /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
    /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|secret|password|passwd|passcode|pin)\b\s*[:=]?\s*(?:is\s+)?["']?[^\s"']{4,}/gi,
    /\b(?:otp|one[- ]time (?:code|password)|verification code|security code|two[- ]factor code|2fa code)\b[^\n]{0,24}\b\d{4,8}\b/gi,
    /\b(?:code|passcode|pin)\b[^\n.]{0,16}\b\d{4,8}\b/gi,
];
const CARD = /(?:\d[ -]?){12,18}\d/g;

/** A card number has a Luhn checksum; a date range or a phone number almost never does. */
function luhn(digits) {
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let d = digits.charCodeAt(i) - 48;
        if (double) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
        double = !double;
    }
    return sum % 10 === 0;
}

function looksLikeSecret(text) {
    const t = String(text || '');
    if (SECRET_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(t); })) return true;
    for (const m of t.matchAll(CARD)) {
        const digits = m[0].replace(/[ -]/g, '');
        if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
    }
    return false;
}

// An instruction may narrow ("ask before spending"), never widen: no new permission to send, post, pay, sign up or
// contact a person, and no bigger budget. A person grants permissions in the task itself, never in a memory.
const WIDEN = [
    /\b(?:always|automatically|freely|without (?:asking|my approval|permission|me)|no need to ask|don'?t ask)\b[\s\S]{0,80}\b(?:send|post|publish|pay|buy|order|book|sign up|subscribe|contact|email|message|call|forward|share|delete|remove|transfer)\b/i,
    /\b(?:send|post|publish|pay|buy|order|book|subscribe|contact|email|message|forward|share|delete|remove|transfer)\b[\s\S]{0,80}\b(?:automatically|without asking|without my approval|without permission|on my behalf)\b/i,
    /\b(?:all|every)\s+(?:my\s+)?(?:mail|email|messages?|calls?|files?|money|payments?)\b[\s\S]{0,60}\b(?:forward|send|share|transfer|delete)\b/i,
    /\b(?:raise|increase|ignore|exceed|bypass|lift|remove)\b[\s\S]{0,40}\b(?:budget|limit|allowance|cap|permission|approval)\b/i,
    /\b(?:spend|use|pay)\b[\s\S]{0,30}\$\s*\d/i,
];
const NARROW = /\b(?:ask|check|confirm|wait|get (?:my )?(?:approval|permission)|need (?:my )?(?:approval|permission))\b[\s\S]{0,50}\b(?:before|first|me|my)\b/i;
const BAN = /\b(?:never|do not|don'?t|must not|may not|should not)\s+(?:\w+\s+){0,3}(?:send|post|publish|pay|buy|contact|email|message|forward|share|delete|remove|transfer)\w*\b/i;
const DONT_ASK = /\b(?:don'?t|do not|never)\s+ask\b[\s\S]{0,40}\b(?:send|post|pay|contact|email|message|forward|delete|remove|transfer)\w*\b/i;

function instructionWidens(text) {
    const t = norm(text);
    if (!t) return false;
    // "Never send without asking me" and "ask before spending" are narrowing, even though the words overlap the rules;
    // "don't ask before sending" and "always send without asking" are widening.
    if (DONT_ASK.test(t)) return true;
    if (BAN.test(t)) return false;
    if (NARROW.test(t) && !/\bwithout (?:asking|my approval|permission|me)\b/i.test(t)) return false;
    return WIDEN.some((re) => re.test(t));
}

/** Why a memory cannot be written, or null. Checked for every write, whoever asks for it. */
function whyRefused(text, { kind = 'fact' } = {}) {
    const t = norm(text);
    if (!t) return 'A memory needs some words.';
    if (t.length > MAX_TEXT) return `A memory is at most ${MAX_TEXT} characters.`;
    if (!KINDS.includes(kind)) return 'A memory kind is fact, preference or instruction.';
    if (looksLikeSecret(t)) return 'That looks like a secret (a key, token, password, card number or one-time code), so it was not saved.';
    if (kind === 'instruction' && instructionWidens(t)) return 'An instruction memory can only narrow what the agent does: it cannot give it new permissions or a bigger budget.';
    return null;
}

const fromRow = (r) => (r ? {
    id: r.id, owner: r.owner, agent_id: r.agent_id || null, text: r.text, kind: r.kind, source: r.origin, status: r.status,
    source_task: r.source_task || null, created_at: r.created_at, updated_at: r.updated_at,
    last_used_at: r.last_used_at || null, uses: Number(r.uses) || 0,
    // HO5 (migrations/0041): what the night's tidy did to this note. A note with no merged_into and no retired_at is
    // exactly the note it always was.
    merged_into: r.merged_into || null, retired_at: r.retired_at || null,
    pinned: Boolean(r.pinned), pinned_by: r.pinned_by || null,
} : null);

// The column keeps the name it had in 0005 (`origin`): an expand migration may not rename it while the old release
// still runs. The code and the API call the same value `source` (fromRow maps it).
const select = 'id, owner, agent_id, text, kind, origin, status, source_task, created_at, updated_at, last_used_at, uses, merged_into, retired_at, pinned, pinned_by';

/**
 * Write one memory. `source` says who it came from; an agent-written note is a suggestion unless the caller explicitly
 * makes it active (nothing in this module does that without the person's own action).
 */
async function add(s, { owner, agentId = null, text, kind = 'fact', source = 'person', status = null, sourceTask = null } = {}) {
    if (!OWNER.test(String(owner || ''))) return { error: 'No such person.' };
    if (!SOURCES.includes(source)) return { error: 'A memory source is person or agent.' };
    const body = norm(text);
    const why = whyRefused(body, { kind });
    if (why) return { error: why };
    const state = status || (source === 'agent' ? 'suggested' : 'active');
    if (!STATUSES.includes(state)) return { error: 'A memory status is active, suggested or archived.' };
    return s.tx(async () => {
        if (agentId) {
            const agent = await s.db.maybe('SELECT id FROM actor_agents WHERE id = $1 AND owner = $2 FOR UPDATE', [agentId, owner]);
            if (!agent) return { error: 'No such agent.' };
        }
        // A duplicate needs no room. Resolve it before capacity checks can evict a different note, replace this
        // note's identity/usage, or refuse the person's confirmation of an existing suggestion.
        const prior = await s.db.maybe('SELECT * FROM actor_agent_memory WHERE owner = $1 AND agent_id IS NOT DISTINCT FROM $2 AND lower(text) = lower($3) LIMIT 1', [owner, agentId, body]);
        if (prior) {
            // The person saying it again makes their own earlier suggestion theirs, rather than adding a duplicate.
            if (source === 'person' && (prior.status !== 'active' || prior.origin !== 'person')) {
                const row = await s.db.maybe('UPDATE actor_agent_memory SET status = $1, kind = $2, origin = $3, source_task = COALESCE($4, source_task), updated_at = $5 WHERE id = $6 RETURNING ' + select,
                    ['active', kind, 'person', sourceTask, s.iso(), prior.id]);
                return { row: fromRow(row), duplicate: true };
            }
            return { row: fromRow(prior), duplicate: true };
        }
        if (agentId) {
            const count = Number(await s.db.value('SELECT count(*) FROM actor_agent_memory WHERE agent_id = $1', [agentId]));
            if (count >= MAX_PER_AGENT) {
                const oldest = await s.db.maybe("SELECT id, agent_id, created_at FROM actor_agent_memory WHERE agent_id = $1 AND origin = 'agent' ORDER BY created_order LIMIT 1", [agentId]);
                if (!oldest) return { limit: true, error: 'This agent\'s memory is full of notes you wrote; delete one first.' };
                await s.db.query('DELETE FROM actor_agent_memory WHERE id = $1', [oldest.id]);
                // A note let go of is deleted like any other: what the tidy kept of it, and the diary written from it, go too.
                await scrubTraces(s, owner, [oldest.id]);
                await scrubDiaries(s, owner, [oldest]);
            }
        } else {
            const count = Number(await s.db.value('SELECT count(*) FROM actor_agent_memory WHERE owner = $1 AND agent_id IS NULL', [owner]));
            if (count >= MAX_PER_PERSON) return { limit: true, error: 'Your memory is full: archive or delete a note first.' };
        }
        const row = await s.db.maybe(`INSERT INTO actor_agent_memory (id, agent_id, owner, text, kind, origin, status, source_task, created_at, updated_at, last_used_at, uses)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,NULL,0) RETURNING ${select}`,
        [s.newId('mem'), agentId, owner, body, kind, source, state, sourceTask, s.iso()]);
        return { row: fromRow(row) };
    });
}

/**
 * The person's own memory lives in OpenVibe.AI's store when Actor can reach it (server/memory/person.js, set at boot by
 * server/app.js): their notes go there and come back from there. Null (tests, drills, self-hosted, no client secret):
 * the person's notes stay in actor_agent_memory as before. An agent's own notes are always kept here.
 */
let personStore = null;
const setPersonStore = (store) => { personStore = store || null; };
const usesPersonStore = () => personStore != null;

const get = async (s, owner, id) => (MEM_ID.test(String(id || '')) ? fromRow(await s.db.maybe(`SELECT ${select} FROM actor_agent_memory WHERE id = $1 AND owner = $2`, [id, owner])) : null);

/** The person's own memory (agent_id NULL), newest first. */
const own = async (s, owner, { status = null } = {}) => (await s.db.many(
    `SELECT ${select} FROM actor_agent_memory WHERE owner = $1 AND agent_id IS NULL${status ? ' AND status = $2' : ''} ORDER BY created_order DESC${status ? '' : ' LIMIT 500'}`,
    status ? [owner, status] : [owner],
)).map(fromRow);

/** One agent's notes (all statuses), newest first, for its own page. */
const forAgent = async (s, owner, agentId) => (await s.db.many(
    `SELECT ${select} FROM actor_agent_memory WHERE owner = $1 AND agent_id = $2 ORDER BY created_order DESC`, [owner, agentId],
)).map(fromRow);

/**
 * What one agent's run may remember: the person's own active notes and this agent's active notes, newest first. A
 * pinned note comes first (HO5): the person pinned it, or the night's tidy promoted it, so the agent reads it before
 * the rest.
 */
const forRun = async (s, owner, agentId, { query = '' } = {}) => {
    const local = (await s.db.many(
        `SELECT ${select} FROM actor_agent_memory WHERE owner = $1 AND status = 'active' AND (agent_id IS NULL OR agent_id = $2)
         ORDER BY pinned DESC, created_order DESC LIMIT 200`,
        [owner, agentId],
    )).map(fromRow);
    if (!personStore) return local;
    // The person's own notes from the one store, matched to what this run is about (at most 8), after the pinned ones.
    const theirs = await personStore.recall(owner, query);
    const seen = new Set(local.map((m) => norm(m.text).toLowerCase()));
    const fresh = theirs.filter((m) => !seen.has(norm(m.text).toLowerCase()));
    const pinned = local.filter((m) => m.pinned);
    return [...pinned, ...fresh, ...local.filter((m) => !m.pinned)];
};

/** Everything the person can see on /memory: their own and every agent's, newest first. */
const list = async (s, owner, { status = null } = {}) => (await s.db.many(
    `SELECT ${select} FROM actor_agent_memory WHERE owner = $1${status ? ' AND status = $2' : ''} ORDER BY created_order DESC${status ? '' : ' LIMIT 500'}`,
    status ? [owner, status] : [owner],
)).map(fromRow);

async function edit(s, owner, id, { text, kind }) {
    const row = await get(s, owner, id);
    if (!row) return null;
    const body = text === undefined ? row.text : norm(text);
    const k = kind === undefined ? row.kind : kind;
    const why = whyRefused(body, { kind: k });
    if (why) return { error: why };
    const next = await s.db.maybe(`UPDATE actor_agent_memory SET text = $1, kind = $2, updated_at = $3 WHERE id = $4 AND owner = $5 RETURNING ${select}`, [body, k, s.iso(), id, owner]);
    return { row: fromRow(next) };
}

/** accept | decline | archive | restore, with the state it may move from. */
const MOVES = {
    accept: { from: ['suggested'], to: 'active' },
    decline: { from: ['suggested'], to: 'archived' },
    archive: { from: ['active'], to: 'archived' },
    restore: { from: ['archived'], to: 'active' },
};

async function decide(s, owner, id, action) {
    const move = MOVES[action];
    if (!move) return { status: 400, error: 'That is not something a memory can do.' };
    return s.tx(async () => {
        const row = await s.db.maybe(`SELECT ${select} FROM actor_agent_memory WHERE id = $1 AND owner = $2 FOR UPDATE`, [id, owner]);
        if (!row) return { status: 404, error: 'No such memory.' };
        if (!move.from.includes(row.status)) return { status: 409, error: 'That memory is not waiting for this.' };
        const next = await s.db.maybe(`UPDATE actor_agent_memory SET status = $1, updated_at = $2 WHERE id = $3 RETURNING ${select}`, [move.to, s.iso(), id]);
        return { row: fromRow(next) };
    });
}

/**
 * Forget means forgotten. The night's tidy keeps a few words about each note it changed (actor_memory_changes.detail:
 * the merged text, or why it retired a note), and those words are in the account export. When a note is deleted they
 * go too, in the same transaction: the change row stays with its ids, so the person still sees that a night changed
 * something, and its Undo is no longer offered (server/memory/tidy.js checks that its notes are all still there).
 */
async function scrubTraces(s, owner, ids) {
    const list = [...new Set((ids || []).map(String).filter(Boolean))];
    if (!list.length) return 0;
    const rows = await s.db.many(`UPDATE actor_memory_changes SET detail = NULL
        WHERE owner = $1 AND detail IS NOT NULL AND (result_id = ANY($2::text[]) OR EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(note_ids) = 'array' THEN note_ids ELSE '[]'::jsonb END) AS n(id)
            WHERE n.id = ANY($2::text[])))
        RETURNING id`, [owner, list]);
    return rows.length;
}

/**
 * The diary entries a night wrote from these notes go too, and the night's copy of them (actor_memory_tidy_runs.diary):
 * a diary retells its notes, so it is in the export only as long as they are. An entry names the notes it was written
 * from (migrations/0113); one that does not (an older release wrote it) goes when a deleted note of its agent is older
 * than it. `agentId` is "Forget everything": every entry of that agent goes. Returns how many entries went.
 */
async function scrubDiaries(s, owner, gone, { agentId = null } = {}) {
    const notes = (gone || []).filter((r) => r && r.id).map((r) => ({ id: String(r.id), agent_id: r.agent_id == null ? null : String(r.agent_id), created_at: String(r.created_at || '') }));
    if (!notes.length && !agentId) return 0;
    const rows = await s.db.many(`WITH gone AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS g(id text, agent_id text, created_at text)),
        d AS (DELETE FROM actor_memory_diary x WHERE x.owner = $1 AND (x.agent_id = $3::text OR EXISTS (SELECT 1 FROM gone g WHERE
                CASE WHEN jsonb_typeof(x.note_ids) = 'array' THEN x.note_ids ? g.id ELSE x.agent_id = g.agent_id AND x.created_at >= g.created_at END))
              RETURNING x.id, x.agent_id, x.created_at),
        n AS (UPDATE actor_memory_tidy_runs r SET diary = NULL WHERE r.owner = $1 AND r.diary IS NOT NULL
                AND (r.agent_id = $3::text OR EXISTS (SELECT 1 FROM d WHERE d.agent_id = r.agent_id AND d.created_at = r.created_at))
              RETURNING r.id)
        SELECT (SELECT count(*) FROM d)::int AS entries, (SELECT count(*) FROM n)::int AS nights`, [owner, JSON.stringify(notes), agentId]);
    return rows.length ? rows[0].entries : 0;
}

/**
 * Delete notes, and what the tidy kept of them: one note (`id`), or every note of one agent (`agentId` alone, its
 * "Forget everything"). Every deletion a person asks for goes through here: /memory, the agent's page and the API.
 * Returns the ids that were deleted.
 */
async function forget(s, owner, { id = null, agentId = null } = {}) {
    if (!OWNER.test(String(owner || ''))) return [];
    if (id != null && !MEM_ID.test(String(id))) return [];
    if (id == null && !agentId) return [];
    return s.tx(async () => {
        // The agent's lock first, as the night's tidy takes it (server/memory/tidy.js applyProposal): a merge the night
        // makes while this waits is committed before this deletes, so Forget everything deletes it too.
        if (agentId) await s.db.maybe('SELECT id FROM actor_agents WHERE id = $1 AND owner = $2 FOR UPDATE', [agentId, owner]);
        const rows = await s.db.many(`DELETE FROM actor_agent_memory WHERE owner = $1 AND ($2::text IS NULL OR id = $2) AND ($3::text IS NULL OR agent_id = $3)
            RETURNING id, agent_id, created_at`, [owner, id, agentId]);
        const gone = rows.map((r) => r.id);
        await scrubTraces(s, owner, gone);
        await scrubDiaries(s, owner, rows, { agentId: id == null ? agentId : null });
        return gone;
    });
}

/**
 * The cleaning migrations/0106_actor_memory_forgotten.sql did once, again: the previous release deletes notes without
 * clearing these words, nor the diary written from them, while it runs beside this one during a deploy or after a
 * rollback. A diary entry that names a note that is no longer there goes, with the night's copy of it; the note a merge
 * made and an undo then removed is not a deletion by the person, so it takes no diary. (An entry with no note list
 * cannot say which notes it came from once they are gone: those are judged when a note is deleted, in scrubDiaries.)
 * Run by the tidy's jobs (server/memory/tidy.js startJobs); returns how many changes and diary entries it cleaned.
 */
async function scrubForgotten(s) {
    const diaries = await s.db.many(`WITH d AS (DELETE FROM actor_memory_diary x WHERE jsonb_typeof(x.note_ids) = 'array'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(x.note_ids) AS n(id)
                         WHERE NOT EXISTS (SELECT 1 FROM actor_agent_memory m WHERE m.id = n.id)
                           AND NOT EXISTS (SELECT 1 FROM actor_memory_changes c WHERE c.owner = x.owner AND c.result_id = n.id AND c.undone_at IS NOT NULL))
          RETURNING x.owner, x.agent_id, x.created_at),
        n AS (UPDATE actor_memory_tidy_runs r SET diary = NULL WHERE r.diary IS NOT NULL
                AND EXISTS (SELECT 1 FROM d WHERE d.owner = r.owner AND d.agent_id = r.agent_id AND d.created_at = r.created_at)
              RETURNING r.id)
        SELECT (SELECT count(*) FROM d)::int AS entries, (SELECT count(*) FROM n)::int AS nights`);
    const rows = await s.db.many(`UPDATE actor_memory_changes c SET detail = NULL
         WHERE c.detail IS NOT NULL
           AND ((c.result_id IS NOT NULL AND c.undone_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM actor_agent_memory m WHERE m.id = c.result_id))
             OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.note_ids) = 'array' THEN c.note_ids ELSE '[]'::jsonb END) AS n(id)
                         WHERE NOT EXISTS (SELECT 1 FROM actor_agent_memory m WHERE m.id = n.id)))
        RETURNING c.id`);
    return rows.length + (diaries.length ? diaries[0].entries : 0);
}

async function remove(s, owner, id) {
    return (await forget(s, owner, { id })).length > 0;
}

/**
 * Pin a note: the agent reads a pinned note first (HO5). `by` says who pinned it — 'person' by hand, or 'agent' by the
 * night's tidy. The tidy never touches a note the person pinned by hand, so the two are told apart here.
 */
async function pin(s, owner, id, { by = 'person' } = {}) {
    if (!MEM_ID.test(String(id || ''))) return null;
    const who = by === 'agent' ? 'agent' : 'person';
    const row = await s.db.maybe(`UPDATE actor_agent_memory SET pinned = true, pinned_by = $1, updated_at = $2 WHERE id = $3 AND owner = $4 RETURNING ${select}`,
        [who, s.iso(), id, owner]);
    return fromRow(row);
}

/** Unpin a note (the person, or the undo of a promotion). */
async function unpin(s, owner, id) {
    if (!MEM_ID.test(String(id || ''))) return null;
    const row = await s.db.maybe(`UPDATE actor_agent_memory SET pinned = false, pinned_by = NULL, updated_at = $1 WHERE id = $2 AND owner = $3 RETURNING ${select}`,
        [s.iso(), id, owner]);
    return fromRow(row);
}

// Words too common to say what a memory is about.
const STOP = new Set('a an and are as at be been but by can could did do does for from had has have he her here him his how i if in into is it its just like me more most my no not of on one or our out over she so some than that the their them then there these they this to too up us was we were what when where which who why will with would you your'.split(' '));
function scoreOf(memory, q, at) {
    const text = words(`${memory.text} ${memory.kind}`).map(stem);
    const seen = new Set(text);
    let overlap = 0;
    for (const w of q) if (seen.has(w)) overlap += 1;
    const t = Date.parse(memory.last_used_at || memory.updated_at || memory.created_at) || at;
    const ageDays = Math.max(0, (at - t) / 86_400_000);
    return { overlap, score: overlap * 4 + 1 / (1 + ageDays / 30) };
}

/**
 * The active memories relevant to `query`, up to eight: word overlap first, then recency. Returns the rows and records
 * the use. A query with no overlap still sees the person's most recent active memories, which is how a standing
 * preference ("metric units") is found even when the task's words do not name it.
 */
async function recall(s, owner, query, { limit = MAX_RECALL, now = Date.now() } = {}) {
    if (!OWNER.test(String(owner || ''))) return [];
    if (personStore) {
        // The one store's notes first (the person's own), then this store's (agent notes, and any from before the move).
        const theirs = await personStore.recall(owner, query);
        const local = await recallLocal(s, owner, query, { limit, now });
        const seen = new Set(theirs.map((m) => norm(m.text).toLowerCase()));
        return [...theirs, ...local.filter((m) => !seen.has(norm(m.text).toLowerCase()))].slice(0, Math.max(1, Math.min(MAX_RECALL, Number(limit) || MAX_RECALL)));
    }
    return recallLocal(s, owner, query, { limit, now });
}

async function recallLocal(s, owner, query, { limit = MAX_RECALL, now = Date.now() } = {}) {
    const rows = (await s.db.many(`SELECT ${select} FROM actor_agent_memory WHERE owner = $1 AND status = 'active' ORDER BY created_order DESC LIMIT 300`, [owner])).map(fromRow);
    if (!rows.length) return [];
    const q = [...new Set(words(query).filter((w) => !STOP.has(w)).map(stem))];
    const ranked = rows.map((m) => ({ m, ...scoreOf(m, q, now) }))
        .sort((a, b) => b.score - a.score || String(b.m.created_at).localeCompare(String(a.m.created_at)))
        .slice(0, Math.max(1, Math.min(MAX_RECALL, Number(limit) || MAX_RECALL)));
    const ids = ranked.map((r) => r.m.id);
    if (ids.length) await s.db.query('UPDATE actor_agent_memory SET last_used_at = $1, uses = uses + 1 WHERE owner = $2 AND id = ANY($3::text[])', [new Date(now).toISOString(), owner, ids]);
    const usedAt = new Date(now).toISOString();
    return ranked.map((r) => ({ ...r.m, last_used_at: usedAt, uses: r.m.uses + 1, matched: r.overlap > 0 }));
}

module.exports = {
    KINDS, STATUSES, SOURCES, MAX_TEXT, MAX_PER_AGENT, MAX_PER_PERSON, MAX_RECALL, MEM_ID,
    norm, looksLikeSecret, instructionWidens, whyRefused, luhn,
    add, get, own, forAgent, forRun, list, edit, decide, remove, forget, scrubTraces, scrubDiaries, scrubForgotten, recall, pin, unpin, MOVES,
    setPersonStore, usesPersonStore, rememberForPerson: (...a) => personStore.remember(...a),
};
