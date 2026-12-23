'use strict';

/**
 * What one run of an Expert costs (plan 254: "visible permissions and price" on the version a person reads). The
 * pricing is openvibe-sdk/agents/blueprint's estimate(); the prices are OpenVibe.Exchange's public model catalog, read
 * through openvibe-sdk/exchange with Actor's own service token. Nothing here is per person: it is the price anyone pays
 * on Exchange's credits, and whether the free allowance can run it.
 *
 *   createExpertPrices({ config, getKey?, fetchImpl?, now?, ttlMs? }).perRun(doc, { fresh? })
 *     → { usd, model, turns, free } | null   (null: off, no key, the catalog unread, or nothing it may use is priced)
 *
 * `fresh` (the install screen and its yes): a catalog older than ten minutes is not answered while its new read runs;
 * that read is waited for (at most its two-second timeout), so a yes is never held to a price already being replaced.
 *
 * The catalog is read at most every ten minutes, one read at a time; a failed read keeps the last good one for up to an
 * hour, after which there is no price until a read succeeds. The switch is ACTOR_EXPERT_PRICES (off by default): off, the
 * Expert page shows no price.
 */

const bp = require('openvibe-sdk/agents/blueprint');
const { createExchangeClient } = require('openvibe-sdk/exchange');
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const TURNS = 4;
const TOKENS = { tokensIn: 2000, tokensOut: 800 };
const RETRY_MS = 60_000;
// A catalog this old is not shown as the price, however many reads failed since: Exchange may have changed its prices.
const MAX_AGE_MS = 60 * 60_000;
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// A price is a number of dollars from 0 up; anything else (a negative, a word) is no price, never a cheaper one.
const priceNum = (v) => { const n = num(v); return n != null && n >= 0 ? n : null; };
const usable = (o) => o && o.status !== 'down' && o.status !== 'retired';

/** Exchange's catalog as the Dispatcher's choices: each chat model's cheapest priced offer on credits, and the allowance where a free offer serves it. */
function choicesOf(catalog) {
    const out = [];
    for (const m of (catalog && Array.isArray(catalog.models) ? catalog.models : [])) {
        // Only a chat model runs an Expert's turns. Exchange also lists embedding, stt, image, video, audio and speech
        // models, and may add kinds: a cheap one of those is never the price of a run.
        if (!m || String(m.kind || 'chat') !== 'chat' || m.uncensored === true) continue;
        const id = String(m.slug || m.canonical || m.id || '');
        if (!id) continue;
        const caps = Object.entries(m.capabilities || {}).filter(([, on]) => on === true).map(([k]) => k);
        const base = { id, name: String(m.name || id), family: String(m.family || id.split('/')[0]), tier: 'medium', caps, context: num(m.context) || 0, available: true };
        const offers = (Array.isArray(m.offers) ? m.offers : []).filter(usable);
        const priced = offers.filter((o) => o.price && priceNum(o.price.in) != null && priceNum(o.price.out) != null)
            .sort((a, b) => (priceNum(a.price.in) + priceNum(a.price.out)) - (priceNum(b.price.in) + priceNum(b.price.out)));
        if (priced[0]) out.push({ ...base, rung: 'credits', price: { in: priceNum(priced[0].price.in), out: priceNum(priced[0].price.out) } });
        if (offers.some((o) => o.free_tier === true)) out.push({ ...base, rung: 'allowance', price: { in: 0, out: 0 } });
    }
    return out;
}

/**
 * The catalog slug of a model id, as Exchange makes it (OpenVibe.AI server/exchange/catalog.js canonicalOf + slugOf):
 * an exact id's quantisation and revision dropped (`org/model:q4@rev` and `org/model@rev` are `org/model`), lower case.
 */
function slugOfModel(id) {
    return String(id || '').replace(/:[^@]*@[^@]*$/, '').replace(/@[^@]*$/, '').toLowerCase().split('/')
        .map((part) => part.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')).filter(Boolean).join('/');
}

/** TURNS calls of TOKENS on CHOICE in dollars, unrounded but for float noise: the page rounds it up, never down. */
function runUsd(choice) {
    const p = (choice && choice.price) || {};
    const exact = TURNS * ((Number(p.in) || 0) * TOKENS.tokensIn + (Number(p.out) || 0) * TOKENS.tokensOut) / 1e6;
    return Math.ceil(exact * 1e9 - 1e-3) / 1e9;
}

/**
 * One run of DOC on CHOICES: the paid price on credits, and whether the free allowance can run it. An exact pick runs
 * on its model (blueprints.contactOf), so only that model is priced: when the catalog has no offer of it that can do
 * the work, there is no price, never the price of another model (estimate() would fall back to the cheapest).
 */
function priceOf(doc, choices) {
    const brain = (doc && doc.brain) || {};
    let list = choices;
    if (brain.pick === 'exact') {
        const slug = slugOfModel(brain.model);
        list = slug ? choices.filter((c) => c.id === slug) : [];
        if (!list.length) return null;
    }
    const paid = bp.estimate(doc, list.filter((c) => c.rung === 'credits'), { turns: TURNS, tokens: TOKENS });
    const free = bp.estimate(doc, list, { turns: TURNS, tokens: TOKENS }).free_on.includes('allowance');
    if (paid.usd_per_run == null && !free) return null;
    return { usd: paid.choice ? runUsd(paid.choice) : null, model: paid.choice ? paid.choice.name : null, turns: TURNS, free };
}

function createExpertPrices({ config, getKey = null, fetchImpl = globalThis.fetch, now = Date.now, ttlMs = 600_000, maxAgeMs = MAX_AGE_MS }) {
    const ai = (config && config.ai) || {};
    const tokens = !getKey && ai.clientSecret ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl || config.networkUrl}/oauth/token`, clientId: ai.clientId,
        clientSecret: ai.clientSecret, audience: ai.audience || 'openvibe.ai', scope: ai.scope || 'ai.run.create', fetch: fetchImpl,
    }) : null;
    const keyOf = getKey || (tokens ? () => tokens.getToken() : null);
    let kept = null;
    let inFlight = null;
    let triedAt = -Infinity;

    async function read() {
        const client = createExchangeClient({ developerKey: await keyOf(), baseUrl: ai.exchangeUrl, fetchImpl, timeoutMs: 2000, maxRetries: 0 });
        const choices = choicesOf(await client.catalog());
        return choices.length ? choices : null;
    }

    // A stale catalog answers at once while a fresh one is read behind it; only the very first read is waited for (and,
    // for a fresh price, the read replacing a stale one), and a failed read is not tried again for a minute, so Exchange
    // being down slows no page after that first one.
    let first = null;
    async function choices(fresh = false) {
        const t = now();
        if (!(kept && t - kept.at < ttlMs) && !inFlight && t - triedAt >= RETRY_MS) {
            triedAt = t;
            inFlight = read().then((value) => { if (value) kept = { at: now(), value }; }, () => {})
                .finally(() => { inFlight = null; });
            if (!first) first = inFlight;
        }
        if (!kept && inFlight && inFlight === first) await inFlight;
        else if (fresh && inFlight && !(kept && now() - kept.at < ttlMs)) await inFlight;
        return kept && now() - kept.at < maxAgeMs ? kept.value : null;
    }

    async function perRun(doc, { fresh = false } = {}) {
        if (!keyOf || !doc) return null;
        const list = await choices(fresh);
        return list ? priceOf(doc, list) : null;
    }

    return { perRun };
}

module.exports = { createExpertPrices, choicesOf, priceOf, slugOfModel, TURNS, MAX_AGE_MS };
