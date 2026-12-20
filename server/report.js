'use strict';

/**
 * Actor's session-report producer (plan item 30, S3): when one of Actor's standalone tasks ends, Actor
 * tells OpenVibe.Report about it — the same POST /internal/session-reports Live's stream part and Codes'
 * finished-task reports use, with source `actor`. Report stores it idempotently per (source, task ref),
 * so a repeat after a crash answers the existing report instead of duplicating, and the raw transcript
 * never leaves Actor (only the summary/timeline below).
 *
 * The token is Actor's own service token, for the audience openvibe.report with the capability
 * report.session.write (Network's principals seed) — the same client-credentials flow as Live's
 * server/report.js. Without a client secret the send fails and the engine logs it once per task;
 * a report can never fail the task it describes.
 *
 * Privacy is gated on the task's EFFECTIVE sharing audience (the shares record, else the owner's
 * default — resolved by the engine and frozen into the durable outbox row with the terminal
 * transition): private and people-only audiences produce no report at all, public/link send with
 * that audience named, and an unknown audience sends nothing. A Private task (mode or visibility)
 * and a non-`user:` requester (app/agent/service) are likewise skipped — Report would otherwise
 * read an unnamed audience as "no choice made" and widen it to the owner's Report-side default.
 * Sends run off the task-ending path (the engine never awaits the network) from the persisted
 * outbox, retry transient failures, and ack a delivery only on Report's confirmed report id;
 * Report's (source, ref) idempotence makes a retry or a duplicate delivery answer the same report.
 */
const TOKEN_TTL_MS = 10 * 60_000;

function createReportClient({ config = {}, fetchImpl = globalThis.fetch, log = console, now = () => Date.now(), retryDelayMs = null } = {}) {
    const base = String(config.reportInternalUrl || process.env.OV_REPORT_INTERNAL_URL || 'http://127.0.0.1:5080').replace(/\/+$/, '');
    const networkUrl = String(config.networkInternalUrl || process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    let cached = null;

    async function token() {
        if (cached && cached.until > now()) return cached.token;
        const clientId = (config.oauth && config.oauth.clientId) || process.env.OV_OAUTH_CLIENT_ID || 'actor';
        const clientSecret = (config.oauth && config.oauth.clientSecret) || process.env.OV_OAUTH_CLIENT_SECRET || '';
        if (!clientId || !clientSecret) throw new Error('Actor has no Network client secret, so it cannot write a session report');
        const body = new URLSearchParams({
            grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret,
            audience: 'openvibe.report', scope: 'report.session.write',
        });
        const res = await fetchImpl(`${networkUrl}/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: body.toString(),
            signal: AbortSignal.timeout(15_000),
        });
        const doc = await res.json().catch(() => null);
        if (!res.ok || !doc || !doc.access_token) throw new Error(`OpenVibe.Network answered ${res.status}`);
        cached = { token: String(doc.access_token), until: now() + TOKEN_TTL_MS };
        return cached.token;
    }

    /**
     * Tell Report that one Actor task ended. Transient failures (a stalled Network token endpoint, a
     * 5xx or a dropped connection from Report) retry with a short backoff — Report stores idempotently
     * per (source, task ref), so a retry can never duplicate; a 4xx is a refusal and fails at once.
     * The caller (the engine hook) does not await this on the task's ending path.
     */
    async function send(payload) {
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await new Promise((ok) => setTimeout(ok, retryDelayMs ? retryDelayMs(attempt) : (attempt === 1 ? 250 : 1000)));
            try {
                const t = await token();
                const res = await fetchImpl(`${base}/internal/session-reports`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${t}` },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(15_000),
                });
                const doc = await res.json().catch(() => null);
                if (!res.ok) {
                    const err = new Error((doc && (doc.detail || doc.error)) || `OpenVibe.Report answered ${res.status}`);
                    err.status = res.status;
                    if (res.status >= 400 && res.status < 500) throw err;
                    lastErr = err;
                    continue;
                }
                return doc;
            } catch (err) {
                if (err && err.status >= 400 && err.status < 500) throw err;
                lastErr = err;
            }
        }
        throw lastErr || new Error('OpenVibe.Report did not answer');
    }

    return { send, token, baseUrl: base };
}

const clip = (value, n) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, n);

/** Dollars as stored: a number, or a display string like "$0.025". Null when there is no usable figure. */
function parseMoney(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const n = Number(String(value).replace(/[$,\s]/g, ''));
    return Number.isFinite(n) ? n : null;
}

function parseJson(value) {
    if (value == null || typeof value === 'object') return value || null;
    try { return JSON.parse(value); } catch { return null; }
}

/**
 * The person a task reports to, or null when the requester is not one: only a `user:` requester
 * resolves to an owner. App, agent and service requesters are skipped — a report needs a real
 * person whose audience choice Report can honour, never a borrowed identity.
 */
function ownerOf(row) {
    const requester = String((row && row.requester) || '');
    return requester.startsWith('user:') ? requester.slice(5) : null;
}

/** The POST body for one ended Actor task row (the wire shape Report's cleanBody accepts), or null
 *  when the task must not be reported: no resolvable person owner, or a Private task. Private is
 *  checked on the task's own mode/visibility — Report would otherwise read `private` as "no choice
 *  made" and apply the owner's Everyone/Link default to content the person marked private. Pure. */
/** A model id as Report names one: a non-empty string, from a string or an object's id/model/name. Never String(object). */
function modelIdOf(value) {
    if (typeof value === 'string') return value.trim() || null;
    if (value && typeof value === 'object') {
        for (const key of ['id', 'model', 'name']) {
            const id = value[key];
            if (typeof id === 'string' && id.trim()) return id;
        }
    }
    return null;
}

function providerOf(value) {
    return value && typeof value === 'object' && typeof value.provider === 'string' && value.provider.trim()
        ? value.provider : null;
}

/**
 * The POST body for one ended task, or null when it must not be reported. `audience` is the task's
 * EFFECTIVE sharing audience (the shares record, else the owner's default), resolved by the engine —
 * never the task row's own visibility field, which Report-side defaults would widen past. Only public
 * and link audiences are ever sent (as Report's public/unlisted); private, people-only and unknown
 * audiences send nothing, so the choice is preserved instead of inherited away.
 */
function buildActorReport(row, nowIso, audience) {
    if (!row) return null;
    if (!['succeeded', 'failed', 'cancelled'].includes(row.state)) return null;
    const owner = ownerOf(row);
    if (!owner) return null;
    if (row.mode === 'private' || row.visibility === 'private') return null;
    const visibility = audience === 'public' ? 'public' : audience === 'link' ? 'unlisted' : null;
    if (!visibility) return null;
    const result = parseJson(row.result) || {};
    const receipt = parseJson(row.receipt) || {};
    const outcome = row.state === 'failed' ? 'failed' : row.state === 'cancelled' ? 'stopped' : 'done';
    const summary = clip(
        (typeof (row && row.result) === 'string' ? row.result : '') || result.summary || result.answer || result.text
        || (row && row.error_detail) || 'Task finished.', 600);
    const started = (row && (row.started_at || row.created_at)) || null;
    const ended = (row && row.finished_at) || nowIso || null;
    const worked = started && ended ? Math.max(0, Math.round((Date.parse(ended) - Date.parse(started)) / 1000)) : 0;
    const receiptModel = receipt.model && typeof receipt.model === 'object' ? receipt.model : null;
    const modelEntry = (() => {
        const fromReceipt = modelIdOf(receiptModel);
        if (fromReceipt) return { id: fromReceipt, ...(providerOf(receiptModel) ? { provider: providerOf(receiptModel) } : {}) };
        const fromRow = modelIdOf(row.model);
        if (fromRow) return { id: fromRow };
        const fromResult = modelIdOf(result.model);
        if (fromResult) return { id: fromResult, ...(providerOf(result.model) ? { provider: providerOf(result.model) } : {}) };
        return null;
    })();
    // The saved cost first (the task row's cost_usd is what Actor metered), then the receipt's total.
    const rawCost = parseMoney(row.cost_usd) ?? parseMoney(receipt.cost && receipt.cost.usd)
        ?? parseMoney(result.cost_usd) ?? parseMoney(result.cost && typeof result.cost === 'object' ? result.cost.usd : result.cost);
    const cost = rawCost != null && rawCost > 0 ? rawCost : null;
    return {
        owner,
        source: 'actor',
        task: { title: clip(row && row.task, 200) || 'Actor task', ref: String((row && row.id) || ''), url: null },
        started_at: started,
        ended_at: ended,
        worked_seconds: Number.isFinite(worked) ? worked : 0,
        outcome,
        stopped_because: outcome === 'failed' ? clip(row && row.error_detail, 300) || null : null,
        summary,
        timeline: [{
            at: ended,
            title: clip(row && row.task, 120) || 'Actor task',
            status: outcome === 'done' ? 'passed' : outcome === 'failed' ? 'failed' : 'skipped',
            detail: clip(row && row.error_detail, 500) || null,
            tests: result.tests || null,
            cost_usd: cost,
        }],
        outputs: [],
        proof: { tests: result.tests || null, screenshots: [], review: null },
        cost_usd: cost,
        models: modelEntry ? [modelEntry] : [],
        highlights: [],
        // The effective sharing audience, frozen by the caller: public or unlisted, always named —
        // omitting it would let Report widen the report to the owner's Report-side default.
        visibility,
    };
}

module.exports = { createReportClient, buildActorReport, ownerOf, parseMoney };
