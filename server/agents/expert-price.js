'use strict';

/**
 * What one run of an Expert costs (plan 254: "visible permissions and price" on the version a person reads). The
 * pricing is openvibe-sdk/agents/blueprint's estimate(); the prices are OpenVibe.Exchange's public model catalog, read
 * through openvibe-sdk/exchange with Actor's own service token. Nothing here is per person: it is the price anyone pays
 * on Exchange's credits, and whether the free allowance can run it.
 *
 *   createExpertPrices({ config, getKey?, fetchImpl?, now?, ttlMs? }).perRun(doc, { fresh?, person? })
 *     → { usd, model, turns, free, own? } | null   (null: off, no key, the catalog unread, or nothing it may use is priced)
 *
 * `fresh` (the install screen and its yes): a catalog older than ten minutes is not answered while its new read runs;
 * that read is waited for (at most its two-second timeout), so a yes is never held to a price already being replaced.
 *
 * The catalog is read at most every ten minutes, one read at a time; a failed read keeps the last good one for up to an
 * hour, after which there is no price until a read succeeds. The switch is ACTOR_EXPERT_PRICES (off by default): off, the
 * Expert page shows no price, and the gallery's cards (GET /api/v1/gallery, /experts) say price null or none.
 *
 * Signed in, perRun(doc, { person: { subject, token } }) also prices the version on the person's own choices: the models
 * their own keys reach and the models on their online computers, from OpenVibe.AI's GET /api/v1/choices read with their
 * own session token (so AI answers for that person only). When one of those is where the Dispatcher would run it (`own`),
 * the page says what it costs them there, beside Exchange's price. Its switch is ACTOR_EXPERT_OWN_PRICES (off by default).
 * A failed or late read is no own price: the page shows Exchange's price alone, never a lower one it could not check. The
 * gallery's cards are the same for everyone, so priceWire never passes a person; nor does the install screen, whose yes is
 * held to Exchange's price (`fresh`).
 */

const bp = require('openvibe-sdk/agents/blueprint');
const { createExchangeClient } = require('openvibe-sdk/exchange');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createClient } = require('openvibe-sdk/core');
const { createAiClient } = require('openvibe-sdk/ai');

const TURNS = 4;
const TOKENS = { tokensIn: 2000, tokensOut: 800 };
const RETRY_MS = 60_000;
// A catalog this old is not shown as the price, however many reads failed since: Exchange may have changed its prices.
const MAX_AGE_MS = 60 * 60_000;
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// A price is a number of dollars from 0 up; anything else (a negative, a word) is no price, never a cheaper one.
const priceNum = (v) => { const n = num(v); return n != null && n >= 0 ? n : null; };
const usable = (o) => o && o.status !== 'down' && o.status !== 'retired';
// What one turn of TOKENS costs at PRICE (dollars a million): the weight every offer is ranked by.
const turnCost = (price) => priceNum(price.in) * TOKENS.tokensIn + priceNum(price.out) * TOKENS.tokensOut;
const arr = (v) => (Array.isArray(v) ? v : []);
// AI's text task: its options are the person's keys and computers for text, the same for every text task.
const OWN_TASK = 'chat.reply';
// The person's own choices are kept this long, and only for this many people at once.
const OWN_TTL_MS = 30_000;
const OWN_MAX = 1000;
const OWN_WAIT_MS = 1500;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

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
        // Cheapest for the run it prices: weighted by the tokens in and out of a turn (TOKENS), as runUsd counts them, so
        // an offer dear on output is not picked over one that costs less for the run because its two prices sum lower.
        const priced = offers.filter((o) => o.price && priceNum(o.price.in) != null && priceNum(o.price.out) != null)
            .sort((a, b) => turnCost(a.price) - turnCost(b.price));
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

/**
 * The person's own choices in OpenVibe.AI's answer to GET /api/v1/choices as the Dispatcher's: a model one of their keys
 * reaches on the key rung (no Vibes; their provider bills them), a model on one of their online computers on the machine
 * rung (free). A key's model can do what Exchange's catalog says the same model can; a computer's model is taken to do
 * nothing beyond plain text, since nothing says it can use tools or see pictures there.
 */
function ownChoicesOf(answer, catalogChoices) {
    const options = (answer && answer.options) || {};
    const known = new Map();
    for (const c of arr(catalogChoices)) if (!known.has(c.id)) known.set(c.id, c);
    const out = [];
    const one = (o, source) => {
        if (!o || o.source !== source || o.adult === true || typeof o.model !== 'string') return null;
        const id = slugOfModel(o.model);
        return id ? { id, name: String(o.name || o.model).slice(0, 80), family: String(o.maker || id.split('/')[0]), tier: 'medium', available: true, price: { in: 0, out: 0 } } : null;
    };
    for (const o of arr(options.keys)) {
        const c = one(o, 'keys');
        const k = c && known.get(c.id);
        if (k) out.push({ ...c, name: k.name, family: k.family, caps: k.caps.slice(), context: k.context, rung: 'key' });
    }
    for (const o of arr(options.machines)) {
        const c = one(o, 'machines');
        if (c) out.push({ ...c, caps: [], context: 0, rung: 'machine', machine: String(o.machine_name || 'your computer').slice(0, 80) });
    }
    return out;
}

/** Where DOC would run among the person's own choices and Exchange's, when that is one of theirs: { rung, model, machine? }. */
function ownOf(doc, catalogChoices, own) {
    if (!own.length) return null;
    const brain = (doc && doc.brain) || {};
    let list = [...own, ...catalogChoices];
    if (brain.pick === 'exact') {
        const slug = slugOfModel(brain.model);
        list = slug ? list.filter((c) => c.id === slug) : [];
    }
    const p = bp.estimate(doc, list, { turns: TURNS, tokens: TOKENS });
    if (!p.choice || (p.choice.rung !== 'machine' && p.choice.rung !== 'key')) return null;
    return { rung: p.choice.rung, model: p.choice.name, ...(p.choice.rung === 'machine' ? { machine: p.choice.machine } : {}) };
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

    // The person's own choices, one read a person at a time, kept OWN_TTL_MS; a failed read is kept as none for as long,
    // so OpenVibe.AI being down slows a person's page once in that time. Only their own token goes, only to AI.
    const ownOn = Boolean(ai.expertOwnPrices && ai.url);
    const mineBy = new Map();
    async function readMine(token) {
        const client = createClient({ token, baseUrls: { ai: ai.url }, fetch: fetchImpl, timeoutMs: OWN_WAIT_MS, deadlineMs: OWN_WAIT_MS, retries: 0, autoDiscover: false });
        return createAiClient(client, { baseUrl: ai.url }).choices.get(OWN_TASK);
    }
    function mine(person) {
        const subject = person && String(person.subject || '');
        if (!ownOn || !SUBJECT.test(subject) || typeof person.token !== 'string' || !person.token) return null;
        const hit = mineBy.get(subject);
        if (hit && (hit.promise || now() - hit.at < OWN_TTL_MS)) return hit.promise || hit.value;
        const promise = readMine(person.token).catch(() => null).then((value) => {
            mineBy.delete(subject);
            mineBy.set(subject, { at: now(), value });
            while (mineBy.size > OWN_MAX) mineBy.delete(mineBy.keys().next().value);
            return value;
        });
        mineBy.set(subject, { promise });
        return promise;
    }

    async function perRun(doc, { fresh = false, person = null } = {}) {
        if (!keyOf || !doc) return null;
        const [list, answer] = await Promise.all([choices(fresh), mine(person)]);
        if (!list) return null;
        const price = priceOf(doc, list);
        const own = answer ? ownOf(doc, list, ownChoicesOf(answer, list)) : null;
        if (!own) return price;
        return { ...(price || { usd: null, model: null, turns: TURNS, free: false }), own };
    }

    return { perRun };
}

/** A price in dollars, rounded up at the shown precision so it never reads lower than the estimate. */
function dollars(n) {
    const d = n >= 1 ? 2 : n >= 0.01 ? 3 : 4;
    const v = Math.ceil(n * 10 ** d - 1e-9) / 10 ** d;
    return v > 0 ? `$${v.toFixed(d)}` : '$0';
}

/** The process's one price reader, so the pages and the API share one catalog; off unless ACTOR_EXPERT_PRICES. A test may put its own in ctx. */
function pricesOf(ctx) {
    const config = ctx.config || {};
    if (ctx.expertPrices === undefined) ctx.expertPrices = config.ai && config.ai.expertPrices && !config.drill ? createExpertPrices({ config }) : null;
    return ctx.expertPrices;
}

/**
 * One run of DOC as a gallery card carries it (Design's gallery reads Actor's list, plan 254): bound to the version it
 * prices, with `shown` rounded up the way Actor's own pages show it. null means no price is known (off, Exchange unread or
 * failed, nothing it may use is priced, or the version is retired and takes no new run). null is never free and never $0.
 */
async function priceWire(ctx, doc, { fresh = false } = {}) {
    const prices = pricesOf(ctx);
    if (!prices || !doc || !(Number(doc.version) >= 1)) return null;
    // Only a published version takes a new run (blueprints.get gives a version its own state): a retired one has no price.
    if (doc.state && doc.state !== 'published') return null;
    const p = await prices.perRun(doc, { fresh }).catch(() => null);
    if (!p || (p.usd == null && p.free !== true)) return null;
    return { version: Number(doc.version), usd: p.usd, shown: p.usd == null ? null : dollars(p.usd), currency: 'USD',
        free: p.free === true, turns: p.turns, model: p.model || null };
}

/**
 * The price a yes is held to (plan 254): a run of DOC read fresh, so a catalog past its ten minutes waits for the read
 * replacing it; null when off, Exchange unread, nothing it may use priced, or DOC not published. The install screen and
 * the update screen read it when they show the yes and again right before they act on it.
 */
async function heldPrice(ctx, doc) {
    const prices = pricesOf(ctx);
    return prices && doc && doc.state === 'published' ? prices.perRun(doc, { fresh: true }).catch(() => null) : null;
}

/**
 * Whether prices are on here (ACTOR_EXPERT_PRICES, or a test's own reader). Off, nothing is priced and a yes carries no
 * price, as before. On, a yes to an update is held to a price read just now: none read (Exchange down or unread, nothing
 * it may use priced, a retired version) is not "no price" but no quote, and moves nothing until one is read (plan 254).
 */
function pricesOn(ctx) {
    return Boolean(pricesOf(ctx));
}

/**
 * The price a screen showed, as its form carries it: `none`, `free` (the allowance only), or the dollars shown with
 * `+free` when the allowance can run it too. A yes counts only for the price its screen named (plan 254).
 */
function priceKey(p) {
    if (!p) return 'none';
    if (p.usd == null) return 'free';
    return `${dollars(p.usd).slice(1)}${p.free ? '+free' : ''}`;
}

/**
 * Whether SAID, the price an API caller says yes to, is NOW, the price as read again (priceWire, fresh): the same version,
 * the same shown dollars and the same allowance, or both none. Anything else (a word, another version) is not a yes to it.
 */
function samePrice(said, now) {
    if (said == null || now == null) return said == null && now == null;
    return typeof said === 'object' && Number(said.version) === now.version && (said.shown === undefined ? null : said.shown) === now.shown && (said.free === true) === now.free;
}

module.exports = { createExpertPrices, choicesOf, priceOf, ownChoicesOf, ownOf, slugOfModel, dollars, pricesOf, priceWire, heldPrice, pricesOn, priceKey, samePrice, TURNS, MAX_AGE_MS, OWN_TTL_MS };
