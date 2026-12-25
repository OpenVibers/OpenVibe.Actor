'use strict';

/**
 * OpenVibe's own Experts, checked on their own examples (plan §AD.28 item 9: "a scorecard per version").
 *
 * For each public version of a `service:actor` Expert that has no check yet, each of its examples (up to three) is:
 *   1. answered from the Expert's own instructions alone: its compiled system prompt and the example's ask, one model
 *      call with no tools (so an Expert that reads the person's apps answers from what the ask says);
 *   2. graded against the example's "good" (what a good answer does) on five levels, Poor to Excellent, through the
 *      Decisions API (one closed question, calibrated).
 * The rows (migration 0084) are the scorecard; the Expert's page shows the mean and each answer with its grade.
 *
 *   run(s, { models, log, limit })   checks up to `limit` versions that have none; → { checked: [ 'bp_x@2' ], skipped }
 *   scoreOf(s, id, version)          → { mean, count, at, rows: [{ example, ask, answer, score, level }] } | null
 *   gradesOf(s, [{ id, version }])   → Map 'id@version' → { version, mean, of, count, at }: a gallery's cards in one read
 */
const bp = require('openvibe-sdk/agents/blueprint');
const blueprints = require('./blueprints');

const LEVELS = ['Poor', 'Weak', 'Fair', 'Good', 'Excellent'];
const MAX_EXAMPLES = 3;

async function due(s, limit) {
    return s.db.many(`SELECT b.id, b.latest, v.doc FROM agent_blueprints b
        JOIN agent_blueprint_versions v ON v.blueprint_id = b.id AND v.version = b.latest
        WHERE b.owner = 'service:actor' AND b.visibility = 'public' AND b.deleted_at IS NULL AND b.latest IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM expert_checks c WHERE c.blueprint_id = b.id AND c.version = b.latest)
        ORDER BY b.id LIMIT $1`, [limit]);
}

const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);

/** One example: the Expert's answer from its instructions, and its grade. → a row, or null when either call failed. */
async function checkOne(models, doc, ex, { signal } = {}) {
    // Each input holds the trial's sample value (blueprints.sampleInput), as Try it does.
    const inputs = Object.fromEntries((doc.inputs || []).map((inp) => [inp.id, blueprints.sampleInput(inp, null)]));
    const system = bp.compile(doc, { inputs, install: { agent: 'agt_check', inputs, places: {} } }).loop.system;
    const out = await models.chat({
        tier: 'smart', maxTokens: 900, signal,
        messages: [
            { role: 'system', content: `${system}\n\n(This is a check of how you answer: you have no tools here. Answer from what the person says.)` },
            { role: 'user', content: String(ex.ask).slice(0, 2000) },
        ],
    });
    const answer = String((out && out.text) || '').trim();
    if (!answer) return null;
    const d = await models.decide({
        input: `What the person asked:\n${String(ex.ask).slice(0, 2000)}\n\nWhat a good answer does:\n${String(ex.good).slice(0, 1000)}\n\nThe answer to grade:\n${answer.slice(0, 6000)}`,
        questions: { grade: { type: 'score', instructions: 'How well does the answer do what a good answer does, for this person and this ask?', criteria: LEVELS } },
        model: 'auto', kind: 'other',
    }, { signal });
    const a = d && d.answers && d.answers.grade;
    const raw = a ? Number(a.score) : NaN;
    if (!Number.isFinite(raw)) return null;
    const level = Math.max(0, Math.min(4, Math.round(raw)));
    return {
        answer: answer.slice(0, 8000), score: Math.round((raw + 1) * 100) / 100, level: LEVELS[level],
        model: (out && (out.model || out.provider)) || null,
        cost: (Number(out && out.cost_usd) || 0) + (Number(d && d.receipt && d.receipt.cost_usd) || 0),
    };
}

async function run(s, { models, log = console, limit = 4, signal = null } = {}) {
    const checked = [];
    let skipped = 0;
    if (!models || typeof models.chat !== 'function' || typeof models.decide !== 'function') return { checked, skipped };
    if (typeof models.decideReady === 'function' && !models.decideReady()) return { checked, skipped };
    for (const row of await due(s, limit)) {
        const doc = parse(row.doc);
        const examples = ((doc && doc.knows && doc.knows.examples) || []).filter((e) => e && e.ask && e.good).slice(0, MAX_EXAMPLES);
        if (!examples.length) { skipped += 1; continue; }
        const results = [];
        for (const [i, ex] of examples.entries()) {
            try {
                const r = await checkOne(models, doc, ex, { signal });
                if (r) results.push({ i, ex, r });
            } catch (err) {
                if (log.warn) log.warn(`[Actor] checking ${row.id}@${row.latest} example ${i}: ${String((err && err.message) || err).slice(0, 160)}`);
            }
        }
        // All of a version's examples, or none: a half-checked version is tried again later, never shown half.
        if (results.length !== examples.length) { skipped += 1; continue; }
        // One write for all of them: a page or a gallery card read between two rows would show a half-made mean.
        await s.tx(async () => {
            for (const { i, ex, r } of results) {
                await s.db.query(`INSERT INTO expert_checks (blueprint_id, version, example, ask, good, answer, score, level, model, cost_usd)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (blueprint_id, version, example) DO NOTHING`,
                [row.id, row.latest, i, String(ex.ask).slice(0, 2000), String(ex.good).slice(0, 1000), r.answer, r.score, r.level, r.model, r.cost]);
            }
        });
        checked.push(`${row.id}@${row.latest}`);
    }
    if (checked.length && log.info) log.info(`[Actor] Experts checked on their examples: ${checked.join(', ')}`);
    return { checked, skipped };
}

/** The mean of a version's graded answers, to one decimal: the figure its page and its gallery card both show. */
const meanOf = (rows) => Math.round((rows.reduce((n, r) => n + Number(r.score), 0) / rows.length) * 10) / 10;

/**
 * The grade of the version each gallery card shows (plan 254), in one read for the whole list: [{ id, version }] →
 * Map 'id@version' → { version, mean, of: 5, count, at }. A card whose version has no check has no entry: an older
 * version's grade never stands for a newer one. A failed read throws; it is never "no grades".
 */
async function gradesOf(s, cards) {
    const want = new Set();
    for (const c of cards || []) if (c && typeof c.id === 'string' && Number.isInteger(c.version) && c.version > 0) want.add(`${c.id}@${c.version}`);
    const out = new Map();
    if (!want.size) return out;
    const pairs = [...want].map((k) => k.split('@'));
    const rows = await s.db.many(`SELECT blueprint_id, version, score, created_at FROM expert_checks
        WHERE blueprint_id = ANY($1::text[]) AND version = ANY($2::int[]) ORDER BY blueprint_id, version, example`,
    [[...new Set(pairs.map((p) => p[0]))], [...new Set(pairs.map((p) => Number(p[1])))]]);
    const by = new Map();
    for (const r of rows) {
        const k = `${r.blueprint_id}@${Number(r.version)}`;
        if (!want.has(k)) continue;
        if (!by.has(k)) by.set(k, []);
        by.get(k).push(r);
    }
    for (const [k, rs] of by) out.set(k, { version: Number(rs[0].version), mean: meanOf(rs), of: 5, count: rs.length, at: rs[0].created_at });
    return out;
}

/**
 * The grades a gallery's cards carry: { state, of(row) }. state is 'off' (ACTOR_EXPERT_GRADES is not 1: nothing is
 * read), 'ok', or 'unread' (the read failed: no card has a grade, and the caller says it could not be read). of(row)
 * is the grade of the row's published version (row.latest), or null.
 */
async function galleryGrades(s, config, list) {
    const none = (state) => ({ state, of: () => null });
    if (!(config && config.expert && config.expert.grades === true)) return none('off');
    const key = (row) => `${row.id}@${Number(row.latest)}`;
    try {
        const map = await gradesOf(s, (list || []).map((x) => ({ id: x.row.id, version: Number(x.row.latest) })));
        return { state: 'ok', of: (row) => map.get(key(row)) || null };
    } catch {
        return none('unread');
    }
}

async function scoreOf(s, id, version) {
    const rows = await s.db.many('SELECT example, ask, answer, score, level, created_at FROM expert_checks WHERE blueprint_id = $1 AND version = $2 ORDER BY example', [id, version]);
    if (!rows.length) return null;
    return {
        mean: meanOf(rows), count: rows.length, at: rows[0].created_at,
        rows: rows.map((r) => ({ example: r.example, ask: r.ask, answer: r.answer, score: Number(r.score), level: r.level })),
    };
}

/** How long a gallery answer whose grades could not be read may be kept, by Actor and by any cache after it. */
const UNREAD_KEEP_MS = 15_000;

/**
 * The Cache-Control of a public gallery answer (the list, one Expert, the /experts page) given its grades' state: a
 * minute when they were read or are off; when they are 'unread', at most 15 s, and only what is left of Actor's own
 * 15 s (`leftMs`, when the answer is a kept copy), so the grades come back soon and no cache holds the miss longer.
 */
function galleryCache(state, leftMs = UNREAD_KEEP_MS) {
    if (state !== 'unread') return 'public, max-age=60';
    const left = Math.min(UNREAD_KEEP_MS, Number.isFinite(leftMs) ? leftMs : 0);
    return `public, max-age=${Math.max(0, Math.floor(left / 1000))}`;
}

module.exports = { run, scoreOf, gradesOf, galleryGrades, galleryCache, UNREAD_KEEP_MS, checkOne, LEVELS };
