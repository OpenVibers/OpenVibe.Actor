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
 */
const TOKEN_TTL_MS = 10 * 60_000;

function createReportClient({ config = {}, fetchImpl = globalThis.fetch, log = console, now = () => Date.now() } = {}) {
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

    /** Tell Report that one Actor task ended. */
    async function send(payload) {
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
            throw err;
        }
        return doc;
    }

    return { send, token, baseUrl: base };
}

const clip = (value, n) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, n);

/** The POST body for one ended Actor task row (the wire shape Report's cleanBody accepts). Pure. */
function buildActorReport(row, nowIso) {
    const result = row && row.result && typeof row.result === 'object' ? row.result : {};
    const outcome = row.state === 'failed' ? 'failed' : row.state === 'cancelled' ? 'stopped' : 'done';
    const summary = clip(
        (typeof (row && row.result) === 'string' ? row.result : '') || result.summary || result.answer || result.text
        || (row && row.error_detail) || 'Task finished.', 600);
    const started = (row && (row.started_at || row.created_at)) || null;
    const ended = (row && row.finished_at) || nowIso || null;
    const worked = started && ended ? Math.max(0, Math.round((Date.parse(ended) - Date.parse(started)) / 1000)) : 0;
    const model = row && row.model ? (typeof row.model === 'object' ? row.model.id : row.model) : null;
    const cost = row && row.receipt && typeof row.receipt === 'object'
        ? (row.receipt.usd != null ? Number(row.receipt.usd) : null) : (row && row.cost_usd != null ? Number(row.cost_usd) : null);
    return {
        owner: String((row && row.requester) || '').replace(/^user:/, ''),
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
        models: model ? [String(model)] : [],
        highlights: [],
        visibility: 'private',
    };
}

module.exports = { createReportClient, buildActorReport };
