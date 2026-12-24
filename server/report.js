'use strict';

const { serviceAuth } = require('openvibe-contracts');
const handoffs = require('./tasks/handoff');
const REPORT_ID = /^rps_[0-9A-HJKMNP-TV-Z]{26}$/;
const PERSON_REQUESTER = /^user:(usr_[0-9A-HJKMNP-TV-Z]{26})$/;
const REPORT_SKIPPED = Symbol('report sharing no longer allows delivery');

/**
 * Actor's session-report producer (plan item 30, S3): when one of Actor's standalone tasks ends, Actor
 * tells OpenVibe.Report about it — the same POST /internal/session-reports Live's stream part and Codes'
 * finished-task reports use, with source `actor`. Report stores it idempotently per (source, task ref),
 * so a repeat after a crash answers the existing report instead of duplicating, and the raw transcript
 * never leaves Actor (only the summary/timeline below).
 *
 * The token is Actor's own service token, for the audience openvibe.report with the capability
 * report.session.write (Network's principals seed) — the same client-credentials flow as Live's
 * server/report.js. Without a client secret the delivery stays pending;
 * a report can never fail the task it describes.
 *
 * Reportable tasks must have current public/link sharing. Pending deliveries carry no content or
 * cached sharing decision; Report deduplicates retries by (source, task ref).
 *
 * Report's write is first-come: a repeat answers the copy it already holds, with that copy's audience. So
 * a POST whose answer was lost may have left a copy, and narrowing, removing the share or erasing the task
 * afterwards must withdraw it (POST /internal/session-reports/withdraw) before anything narrower is sent or
 * the delivery is dropped. Only an answer that names `withdrawn` true or false confirms a withdrawal.
 */
function createReportClient({ config = {}, fetchImpl = globalThis.fetch, retryDelayMs = null } = {}) {
    const base = String(config.reportInternalUrl || process.env.OV_REPORT_INTERNAL_URL || 'http://127.0.0.1:5080').replace(/\/+$/, '');
    const networkUrl = String(config.networkInternalUrl || process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    const clientId = (config.oauth && config.oauth.clientId) || process.env.OV_OAUTH_CLIENT_ID || 'actor';
    const clientSecret = (config.oauth && config.oauth.clientSecret) || process.env.OV_OAUTH_CLIENT_SECRET || '';
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: networkUrl + '/oauth/token', clientId, clientSecret,
        audience: 'openvibe.report', scope: 'report.session.write', fetchImpl, timeoutMs: 15_000,
    });
    const token = () => {
        if (!clientId || !clientSecret) throw new Error('Actor has no Network client secret, so it cannot write a session report');
        return tokens.getToken();
    };

    /**
     * Tell Report that one Actor task ended. Transient failures (a stalled Network token endpoint, a
     * 5xx or a dropped connection from Report) retry with a short backoff — Report stores idempotently
     * per (source, task ref), so a retry can never duplicate; a Report 401 refreshes once. Other 4xx responses fail at once.
     * The caller (the engine hook) does not await this on the task's ending path.
     */
    async function send(payload, { authorize = null } = {}) {
        let lastErr = null;
        let refreshed = false;
        async function post() {
            const t = await token();
            // Check after token retrieval, just before every POST, including transport/auth retries.
            const current = authorize ? await authorize() : payload;
            if (!current) return null;
            return fetchImpl(base + '/internal/session-reports', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + t },
                body: JSON.stringify(current),
                signal: AbortSignal.timeout(15_000),
            });
        }
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await new Promise((ok) => setTimeout(ok, retryDelayMs ? retryDelayMs(attempt) : (attempt === 1 ? 250 : 1000)));
            try {
                let res = await post();
                if (res && res.status === 401 && !refreshed) {
                    refreshed = true;
                    tokens.invalidate();
                    res = await post();
                }
                if (!res) return REPORT_SKIPPED;
                if (res.status === 401) tokens.invalidate();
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

    /**
     * Ask Report to withdraw the copy it may hold of one Actor task. True only when Report answers with a
     * boolean `withdrawn` (false: it held none); anything else, a missing route included, throws so the
     * caller keeps the copy on its books and retries.
     */
    async function withdraw(taskRef) {
        const post = async () => fetchImpl(base + '/internal/session-reports/withdraw', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + await token() },
            body: JSON.stringify({ source: 'actor', task_ref: String(taskRef) }),
            signal: AbortSignal.timeout(15_000),
        });
        let res = await post();
        if (res.status === 401) { tokens.invalidate(); res = await post(); }
        const doc = await res.json().catch(() => null);
        if (!res.ok || !doc || typeof doc.withdrawn !== 'boolean') {
            const err = new Error(`OpenVibe.Report did not confirm the withdrawal (${res.status})`);
            err.status = res.status;
            throw err;
        }
        return true;
    }

    return { send, withdraw, token, baseUrl: base };
}

const clip = (value, n) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, n);

/** Dollars as stored: a number, or a display string like "$0.025". Null when there is no usable figure. */
function parseMoney(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const dollars = String(value).replace(/[$,\s]/g, '');
    if (!dollars) return null;
    const n = Number(dollars);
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
    return PERSON_REQUESTER.exec(String((row && row.requester) || ''))?.[1] || null;
}

const modelText = (value) => typeof value === 'string' && value.trim() && value.trim() !== '[object Object]' ? value.trim() : null;

/** Use model ids from actual provider metadata, including existing nested receipt objects. */
function modelOf(value, provider = null, depth = 0) {
    const id = modelText(value);
    if (id) return { id, ...(provider ? { provider } : {}) };
    if (!value || typeof value !== 'object' || depth >= 3) return null;
    const source = modelText(value.provider) || provider;
    for (const key of ['id', 'model', 'name']) {
        const model = modelOf(value[key], source, depth + 1);
        if (model) return model;
    }
    return null;
}

function hasReportOwner(row) {
    return Boolean(ownerOf(row)) && row.mode !== 'private' && row.visibility !== 'private';
}

function isReportAck(ack) {
    return Boolean(ack && [ack.id, ack.report_id].some((id) => typeof id === 'string' && REPORT_ID.test(id)));
}

/**
 * The POST body for one ended task, or null when it must not be reported. `audience` is the task's
 * current sharing record, resolved by the engine —
 * never the task row's own visibility field, which Report-side defaults would widen past. Only public
 * and link audiences are ever sent (as Report's public/unlisted); private, people-only and unknown
 * audiences send nothing, so the choice is preserved instead of inherited away.
 */
function buildActorReport(row, nowIso, audience) {
    if (!row) return null;
    if (!['succeeded', 'failed', 'cancelled'].includes(row.state)) return null;
    if (!hasReportOwner(row)) return null;
    const owner = ownerOf(row);
    const visibility = audience === 'public' ? 'public' : audience === 'link' ? 'unlisted' : null;
    if (!visibility) return null;
    const result = parseJson(row.result) || {};
    const receipt = parseJson(row.receipt) || {};
    // A succeeded run whose Codes hand-off Actor did not see end (tasks/handoff.js) is not finished, so it is never
    // "done": Report has no "not finished", so it is stopped, with the hand-off's own line, and its step still started.
    const unfinished = row.state === 'succeeded' && handoffs.isUnfinished(result);
    const outcome = row.state === 'failed' ? 'failed' : row.state === 'cancelled' || unfinished ? 'stopped' : 'done';
    const stoppedBecause = outcome === 'failed' ? clip(row.error_detail, 300)
        : unfinished ? clip(`Not finished. ${handoffs.words(result.handoff)} Actor has stopped following it.`, 300) : '';
    const summary = clip(
        (typeof (row && row.result) === 'string' ? row.result : '') || result.summary || result.answer || result.text
        || (row && row.error_detail) || 'Task finished.', 600);
    const started = (row && (row.started_at || row.created_at)) || null;
    const ended = (row && row.finished_at) || nowIso || null;
    const worked = started && ended ? Math.max(0, Math.round((Date.parse(ended) - Date.parse(started)) / 1000)) : 0;
    const modelEntry = modelOf(receipt.model) || modelOf(result.model) || modelOf(row.model);
    // The saved cost first (the task row's cost_usd is what Actor metered), then the receipt's total. A metered
    // $0 is a known cost and is sent as 0; only a missing figure is null (Report shows it as unknown).
    const rawCost = parseMoney(row.cost_usd) ?? parseMoney(receipt.cost && receipt.cost.usd)
        ?? parseMoney(result.cost_usd) ?? parseMoney(result.cost && typeof result.cost === 'object' ? result.cost.usd : result.cost);
    const cost = rawCost != null && rawCost >= 0 ? rawCost : null;
    return {
        owner,
        source: 'actor',
        task: { title: clip(row && row.task, 200) || 'Actor task', ref: String((row && row.id) || ''), url: null },
        started_at: started,
        ended_at: ended,
        worked_seconds: Number.isFinite(worked) ? worked : 0,
        outcome,
        // Optional in report.session-write-request@1 and a string when present: a failure's reason, or why it is not finished.
        ...(stoppedBecause ? { stopped_because: stoppedBecause } : {}),
        summary,
        timeline: [{
            at: ended,
            title: clip(row && row.task, 120) || 'Actor task',
            status: outcome === 'done' ? 'passed' : outcome === 'failed' ? 'failed' : unfinished ? 'started' : 'skipped',
            detail: clip(row && row.error_detail, 500) || null,
            tests: result.tests || null,
            cost_usd: cost,
        }],
        outputs: [],
        proof: { tests: result.tests || null, screenshots: [], review: null },
        cost_usd: cost,
        // report.session-write-request@1: models are model ids as strings (Report stores String(each)).
        models: modelEntry ? [modelEntry.id.slice(0, 120)] : [],
        highlights: [],
        // The current sharing audience: public or unlisted, always named —
        // omitting it would let Report widen the report to the owner's Report-side default.
        visibility,
    };
}

module.exports = { createReportClient, buildActorReport, hasReportOwner, isReportAck, modelOf, REPORT_SKIPPED };
