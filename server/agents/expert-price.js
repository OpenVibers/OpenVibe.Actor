'use strict';

/**
 * What one run of an Expert costs (plan 254: "visible permissions and price" on the version a person reads). The
 * pricing is openvibe-sdk/agents/blueprint's estimate(); the prices are OpenVibe.Exchange's public model catalog, read
 * through openvibe-sdk/exchange with Actor's own service token. Nothing here is per person: it is the price anyone pays
 * on Exchange's credits, and whether the free allowance can run it.
 *
 *   createExpertPrices({ config, getKey?, fetchImpl?, now?, ttlMs? }).perRun(doc)
 *     → { usd, model, turns, free } | null   (null: off, no key, the catalog unread, or nothing it may use is priced)
 *
 * The catalog is read at most every ten minutes, one read at a time; a failed read keeps the last good one. The switch
 * is ACTOR_EXPERT_PRICES (off by default): off, the Expert page shows no price.
 */

const bp = require('openvibe-sdk/agents/blueprint');
const { createExchangeClient } = require('openvibe-sdk/exchange');
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const TURNS = 4;
const RETRY_MS = 60_000;
const NOT_CHAT = new Set(['embedding', 'stt', 'tts', 'image', 'rerank', 'moderation']);
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const usable = (o) => o && o.status !== 'down' && o.status !== 'retired';

/** Exchange's catalog as the Dispatcher's choices: each chat model's cheapest priced offer on credits, and the allowance where a free offer serves it. */
function choicesOf(catalog) {
    const out = [];
    for (const m of (catalog && Array.isArray(catalog.models) ? catalog.models : [])) {
        if (!m || NOT_CHAT.has(String(m.kind || 'chat')) || m.uncensored === true) continue;
        const id = String(m.slug || m.canonical || m.id || '');
        if (!id) continue;
        const caps = Object.entries(m.capabilities || {}).filter(([, on]) => on === true).map(([k]) => k);
        const base = { id, name: String(m.name || id), family: String(m.family || id.split('/')[0]), tier: 'medium', caps, context: num(m.context) || 0, available: true };
        const offers = (Array.isArray(m.offers) ? m.offers : []).filter(usable);
        const priced = offers.filter((o) => o.price && num(o.price.in) != null && num(o.price.out) != null)
            .sort((a, b) => (num(a.price.in) + num(a.price.out)) - (num(b.price.in) + num(b.price.out)));
        if (priced[0]) out.push({ ...base, rung: 'credits', price: { in: num(priced[0].price.in), out: num(priced[0].price.out) } });
        if (offers.some((o) => o.free_tier === true)) out.push({ ...base, rung: 'allowance', price: { in: 0, out: 0 } });
    }
    return out;
}

/** One run of DOC on CHOICES: the paid price on credits, and whether the free allowance can run it. */
function priceOf(doc, choices) {
    const paid = bp.estimate(doc, choices.filter((c) => c.rung === 'credits'), { turns: TURNS });
    const free = bp.estimate(doc, choices, { turns: TURNS }).free_on.includes('allowance');
    if (paid.usd_per_run == null && !free) return null;
    return { usd: paid.usd_per_run, model: paid.choice ? paid.choice.name : null, turns: TURNS, free };
}

function createExpertPrices({ config, getKey = null, fetchImpl = globalThis.fetch, now = Date.now, ttlMs = 600_000 }) {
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

    // A stale catalog answers at once while a fresh one is read behind it; only the first read is waited for, and a
    // failed read is not tried again for a minute, so Exchange being down never slows every page.
    async function choices() {
        const t = now();
        if (!(kept && t - kept.at < ttlMs) && !inFlight && t - triedAt >= RETRY_MS) {
            triedAt = t;
            inFlight = read().then((value) => { if (value) kept = { at: now(), value }; }, () => {})
                .finally(() => { inFlight = null; });
        }
        if (!kept && inFlight) await inFlight;
        return kept ? kept.value : null;
    }

    async function perRun(doc) {
        if (!keyOf || !doc) return null;
        const list = await choices();
        return list ? priceOf(doc, list) : null;
    }

    return { perRun };
}

module.exports = { createExpertPrices, choicesOf, priceOf, TURNS };
