'use strict';

/**
 * The tiered model layer (Actor v2, stage V2-1). Every model call in the one loop goes through one interface:
 *
 *   chat({ tier, messages, tools, json, maxTokens, signal, avoidFamily, latency, subject })
 *     → { message, text, toolCalls, usage, cost_usd, model, provider, family, tier, latency_class }
 *
 * Tiers, never model names, in code:
 *   fast     classifying, the plan, small steps
 *   smart    the loop
 *   best     hard tasks and mode "best"
 *   check    the verifier, in another family than the writer
 *   vision   reading images and screens
 *
 * A tier is pinned by config (`ACTOR_MODEL_SMART=openai:gpt-5.1`; provider one of openai, deepseek, runtime,
 * compatible, local). Absent, the tier takes the strongest model each configured key offers: at boot the providers'
 * own model lists are read (`GET <base>/models`) and ranked by PREFERRED below, which carries the day it was checked.
 * A provider whose list cannot be read falls back to the model the operator configured for that endpoint, and a
 * provider that is not configured never appears. `smart` and `best` never take a mini/nano/flash model while the
 * key offers anything stronger.
 *
 * Money is usage × the rate card, as before (agents/providers.js priceUsage): the card is the operator's per-million
 * price when configured, else the published card for that provider (agents/catalog.js RATES). Every call's
 * cost_usd goes back to the caller, which meters it (the task's `meter`).
 *
 * createModels({ config, rates, fetchImpl, log, now }) → {
 *   warm(), chat(...), resolve(tier, { avoidFamily }), tierList(), modelList(), providerList(), tierConfig,
 *   aiCatalog()   OpenVibe.AI's aliases and exact ids (PLAN G-P9; ACTOR_AI_CATALOG, cached ~5 minutes)
 *   latencyClass()  the class a call here may ask for: 'batch' on OpenVibe.AI's router, 'background' otherwise
 * }
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const { serviceAuth } = require('openvibe-contracts');
const { createClient: createSdkClient } = require('openvibe-sdk/core');
const { createAiClient } = require('openvibe-sdk/ai');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { chatClient, priceUsage, readStream, ProviderError } = require('../agents/providers');

// openvibe-sdk/ai-meter (0.164.0+) is required when the process has a meter, so a build without it still boots.
let meterLib = null;
const meterLibOf = () => (meterLib || (meterLib = require('openvibe-sdk/ai-meter')));
const aiCatalogLib = require('./ai-catalog');
const { allowanceSpent, autoRoute } = require('./allowance');
const { noteCall } = require('./receipt-calls');

class ModelError extends Error {
    constructor(message, { code = 'actor.model.unavailable' } = {}) { super(message); this.code = code; }
}

// Ranked strongest first, checked against each provider's model list on 2026-10-30. A model the provider lists but
// this table does not know is still available by pinning it; it is not chosen by default (a fine-tune could be).
const PREFERRED_CHECKED = '2026-10-30';
const PREFERRED = {
    openai: ['gpt-5.1', 'gpt-5-pro', 'gpt-5', 'o4', 'o3', 'gpt-4.1', 'gpt-4o', 'gpt-5-mini', 'o4-mini', 'o3-mini', 'gpt-5-nano', 'gpt-4.1-mini', 'gpt-4o-mini'],
    // DeepSeek V4.1 Flash leads its family by the owner's choice (10-30: "don't use DeepSeek Pro … use Flash 4.1").
    deepseek: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-reasoner', 'deepseek-chat'],
    runtime: [],
    compatible: [],
    local: [],
};
// The fast tier takes a small, cheap chat model, in this order of preference; an unknown small model is the last resort.
const FAST_PREFERRED = ['gpt-5-nano', 'gpt-4o-mini', 'gpt-4.1-mini', 'gpt-5-mini', 'o4-mini', 'o3-mini'];
// Not chat models: embeddings, audio, images, moderation, research agents and dated snapshots (a moving alias is preferred).
const NOT_CHAT = /(embed|whisper|tts|audio|image|dall-e|moderation|transcribe|realtime|search-|research|codex|computer-use|-\d{4}-\d{2}-\d{2}$)/i;
const SMALL_RE = /(nano|mini|flash|small|lite|tiny|(?:^|[^a-z])(?:1|3|7|8|13)b(?:$|[^a-z]))/i;
// DeepSeek's Flash is its full V4.1 model, not a small one: it may take any tier (the owner's pick, 10-30).
const FULL = new Set(['deepseek-flash']);
const SMALL = { test: (m) => !FULL.has(String(m)) && SMALL_RE.test(String(m)) };

const TIERS = ['fast', 'smart', 'best', 'check', 'vision'];
const PROVIDERS = ['openai', 'deepseek', 'runtime', 'compatible', 'local'];
// The latency classes of a run (OpenVibe.AI, plan track BA): how long the caller may wait. A caller may ask for a
// slower class than the route's own, never a faster one.
const LATENCY_CLASSES = ['interactive', 'background', 'batch'];
// OpenVibe.AI (plan L55 C3): the gateway, NOT one of the operator's providers. It holds no key of its own. With
// ACTOR_AI_ROUTER on it IS the model layer (every tier is a run of ai.complete on AI's router); with it off, it is
// still reached when a person chooses their own key (sealed in AI's vault).
const AI_PROVIDER = 'openvibe-ai';
/**
 * The credential provider OpenVibe.AI knows for a saved own-key choice. AI calls Google's keys gemini; the person's
 * own computer is link there (its credentials store and selfForRun name it link, at no cost), so the old own:node
 * alias goes as link too — AI has no node credential and refuses one. Applied at dispatch only: the saved choice stands.
 */
function aiCredentialProvider(provider) {
    if (provider === 'google') return 'gemini';
    if (provider === 'node') return 'link';
    return provider;
}

/**
 * A model call's connection, tried again when it failed before any answer came (11-21: one dropped connection to
 * Exchange, five calls into a Teach lesson, ended the lesson with "OpenVibe.Exchange could not be reached"). Up to two
 * more tries, 0.3 s and 0.6 s apart; never after a timeout or a cancel, and never once an answer has started (the
 * request body is a string, so a try sends exactly the same request).
 */
async function connect(fetchImpl, url, init) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fetchImpl(url, init);
        } catch (err) {
            const stopped = (init.signal && init.signal.aborted) || (err && (err.name === 'TimeoutError' || err.name === 'AbortError'));
            if (stopped || attempt >= 2) throw err;
            await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
    }
}

// The highest output allowance OpenVibe.AI, Exchange and the router are sent (each clamps to it), which a raise for the
// answer also stays under, and the room a call whose reasoning ate its allowance gets when it is made again.
const MAX_ALLOWANCE = 16000;
const ANSWER_ROOM = 4096;

/** The call stopped at its allowance with no text and no tool call: the reasoning took all of it. */
function reasoningAteAnswer(r) {
    if (!r || r.finish !== 'length') return false;
    if (Array.isArray(r.toolCalls) && r.toolCalls.length) return false;
    return !String(r.text || '').trim();
}

/**
 * Why one model call ended, on the task's receipt (plan 249, "Preserve task evidence when switching models"), so a
 * switch of model or rung says why the call before it stopped. A call that answered: `tool_calls`, `answered`,
 * `refused` (an explicit refusal or the provider's content filter), `cut` (it ran out of room before any answer) or
 * `no_answer`. A call that threw: `unavailable` (a rate limit, an outage, the spent free allowance: another road may
 * answer), `refused`, `cancelled` or `error`. The loop marks a call whose answer the check turned down `failed_check`.
 * Only these words go on the receipt, never the provider's message.
 */
const RECEIPT_CALL = Symbol.for('openvibe.actor.receipt-call');
function endOfCall(r) {
    if (Array.isArray(r.toolCalls) && r.toolCalls.length) return 'tool_calls';
    const refusal = r.message && r.message.refusal;
    if (r.finish === 'content_filter' || (typeof refusal === 'string' && refusal.trim())) return 'refused';
    if (String(r.text || '').trim()) return 'answered';
    return r.finish === 'length' ? 'cut' : 'no_answer';
}
const OUTAGE_CODES = ['actor.provider.rate_limited', 'actor.provider.unreachable', 'ai.model_unavailable'];
function endOfFailure(err, signal) {
    const code = String((err && err.code) || ''), upstream = String((err && err.upstreamCode) || ''), status = Number(err && err.status) || 0;
    if ((signal && signal.aborted) || (err && err.name === 'AbortError') || code === 'actor.task.cancelled') return 'cancelled';
    if (code === 'actor.provider.refused' || status === 451 || /content[_-]?filter|refus/.test(upstream)) return 'refused';
    if (allowanceSpent(err) || status === 429 || status >= 500 || OUTAGE_CODES.includes(code) || OUTAGE_CODES.includes(upstream)) return 'unavailable';
    return 'error';
}

/** An answer worth giving: a tool call, or text that is neither blank nor a refusal (nor cut by a content filter). */
function usableAnswer(r) {
    if (!r) return false;
    if (Array.isArray(r.toolCalls) && r.toolCalls.length) return true;
    if (r.finish === 'content_filter') return false;
    const refusal = r.message && r.message.refusal;
    if (typeof refusal === 'string' && refusal.trim()) return false;
    return Boolean(String(r.text || '').trim());
}

/**
 * The allowance a call whose reasoning ate its answer is made again with, or null when there is no real room to give:
 * the whole ANSWER_ROOM must fit under MAX_ALLOWANCE (a raise cut short by the ceiling buys a second empty call), and
 * the call must have stopped at the allowance Actor sent (`sent`). A stop below it is the model's own output ceiling,
 * which no larger allowance moves; a call with no usage at all is not known to have stopped at Actor's allowance.
 */
function answerRoomFor(r, { asked, sent }) {
    if (!reasoningAteAnswer(r)) return null;
    const raised = asked + ANSWER_ROOM;
    if (!(asked >= 1) || raised > MAX_ALLOWANCE) return null;
    const output = Number(r.usage && r.usage.output) || 0;
    if (output < sent) return null;
    return raised;
}

/** A failed retry still names what the first call cost: the caller settles every known cost (plan 258). */
function withKnownCost(err, first, room) {
    const e = err instanceof Error ? err : new Error(String(err));
    try {
        e.cost_usd = (Number(e.cost_usd) || 0) + (Number(first.cost_usd) || 0);
        e.usage = first.usage || null;
        e.answer_room = room;
    } catch { /* a frozen error keeps its own fields */ }
    return e;
}

/** Parse a pinned tier value: "openai:gpt-5.1", or a bare model on the first configured provider. */
function parsePin(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    const i = text.indexOf(':');
    if (i < 0) return { provider: null, model: text };
    return { provider: text.slice(0, i).trim(), model: text.slice(i + 1).trim() };
}

/**
 * A stated card's price for one typical call (2000 tokens in, 500 out, plus its per-call fee), or null when the card
 * does not state it. Input and output must each be typed as a finite, non-negative number: a missing field is unknown,
 * never $0, and an explicit 0 is a real zero. A per-call fee, when the card names one, must be such a number too.
 */
function statedCardUsd(card) {
    if (!card || typeof card !== 'object') return null;
    const rate = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    const input = rate(card.input_usd_per_mtok);
    const output = rate(card.output_usd_per_mtok);
    if (input == null || output == null) return null;
    let perCall = 0;
    if (card.per_call_usd !== undefined) {
        perCall = rate(card.per_call_usd);
        if (perCall == null) return null;
    }
    return (input * 2000 + output * 500) / 1e6 + perCall;
}

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));

function createModels({ config, rates = {}, fetchImpl = globalThis.fetch, log = console, now = () => Date.now(), meter = null } = {}) {
    const cfg = config.models || { tiers: {}, providerOrder: [], listTimeoutMs: 5000 };
    const p = config.providers || {};
    const ai = config.ai || {};
    const order = (cfg.providerOrder && cfg.providerOrder.length ? cfg.providerOrder : PROVIDERS).filter((k) => PROVIDERS.includes(k));
    for (const k of PROVIDERS) if (!order.includes(k)) order.push(k);

    // What each endpoint is, and whether the operator configured it.
    const endpoints = {
        openai: { baseUrl: trimSlash(p.openai && p.openai.baseUrl), apiKey: (p.openai && p.openai.apiKey) || '', model: (p.openai && p.openai.model) || '', family: 'openai' },
        deepseek: { baseUrl: trimSlash(p.deepseek && p.deepseek.baseUrl), apiKey: (p.deepseek && p.deepseek.apiKey) || '', model: (p.deepseek && p.deepseek.model) || '', family: 'deepseek' },
        runtime: { baseUrl: trimSlash(p.runtime && p.runtime.url), apiKey: (p.runtime && p.runtime.apiKey) || '', model: (p.runtime && p.runtime.model) || '', family: 'runtime' },
        compatible: { baseUrl: trimSlash(p.compatible && p.compatible.baseUrl), apiKey: (p.compatible && p.compatible.apiKey) || '', model: (p.compatible && p.compatible.model) || '', family: 'compatible' },
        local: { baseUrl: trimSlash(p.local && p.local.url), apiKey: '', model: (p.local && p.local.model) || '', family: 'local' },
        // OpenVibe.AI: no api key (Actor holds none), no model of its own (AI routes), one family of its own.
        'openvibe-ai': { baseUrl: trimSlash(ai.url), apiKey: '', model: '', family: 'openvibe-ai' },
    };
    const listed = {};       // provider → the provider's model ids (as read at boot)
    const listErrors = {};   // provider → why its list could not be read
    let resolved = {};       // tier → descriptor
    let warmPromise = null;
    let warmed = false;

    /** The rate card for one provider: the operator's typed price first, else the published card. */
    function cardFor(key) {
        const base = rates[key] || {};
        const own = p[key] || {};
        return {
            input_usd_per_mtok: own.inputUsdPerMtok != null ? own.inputUsdPerMtok : (base.input_usd_per_mtok || 0),
            cached_usd_per_mtok: own.cachedUsdPerMtok != null ? own.cachedUsdPerMtok : base.cached_usd_per_mtok,
            output_usd_per_mtok: own.outputUsdPerMtok != null ? own.outputUsdPerMtok : (base.output_usd_per_mtok || 0),
            per_call_usd: base.per_call_usd || 0,
        };
    }

    function availability(key) {
        const e = endpoints[key];
        if (!e.baseUrl) return { available: false, reason: `no ${key} endpoint is configured on this server` };
        if ((key === 'openai' || key === 'deepseek') && !e.apiKey) return { available: false, reason: `no ${key} key is configured on this server` };
        if ((key === 'runtime' || key === 'local') && !e.model) return { available: false, reason: `no model is configured for the ${key} endpoint` };
        if (key === AI_PROVIDER) {
            if (!e.baseUrl) return { available: false, reason: 'no OpenVibe.AI endpoint is configured on this server' };
            if (!ai.clientSecret) return { available: false, reason: 'Actor has no Network client secret for OpenVibe.AI' };
            return { available: true };
        }
        return { available: true };
    }

    // ── OpenVibe.AI's router (the AI layer of this product) ────────────────────────────────────────
    // With ACTOR_AI_ROUTER on, every tier is a name on AI's router (a policy alias, or an exact id) and no provider
    // key is read. The token is Actor's own service token; the person the task belongs to rides as on_behalf_of, so
    // their allowance and their Balance pay and the run is theirs.
    const routerModels = ai.models && typeof ai.models === 'object' ? ai.models : {};
    const routerOn = () => Boolean(ai.router) && availability(AI_PROVIDER).available;
    const routerModel = (tier) => String(routerModels[tier] || 'openvibe');
    // What a route on OpenVibe.AI says when this server has no way to reach it (the dispatch's own words).
    const AI_UNREACHABLE = Object.freeze({ available: false, code: 'actor.model.unavailable', reason: 'OpenVibe.AI is not configured on this server (no Network client secret)' });
    let routerClients = null;
    function routerClient() {
        if (routerClients) return routerClients;
        if (!routerOn()) return null;
        const tokens = createServiceTokenClient({
            tokenUrl: `${config.networkInternalUrl || config.networkUrl}/oauth/token`,
            clientId: ai.clientId, clientSecret: ai.clientSecret,
            audience: ai.audience || 'openvibe.ai', scope: ai.scope || 'ai.run.create', fetch: fetchImpl,
        });
        const client = createSdkClient({ baseUrl: trimSlash(ai.url), getToken: async () => tokens.getToken(), fetch: fetchImpl, retries: 0 });
        routerClients = { tokens, client, ai: createAiClient(client, { baseUrl: trimSlash(ai.url) }) };
        return routerClients;
    }

    async function listAt(key) {
        const e = endpoints[key];
        if (!e.baseUrl) return [];
        const url = `${e.baseUrl}/models`;
        const timeout = AbortSignal.timeout(Math.max(500, cfg.listTimeoutMs || 5000));
        try {
            const res = await fetchImpl(url, { headers: { accept: 'application/json', ...(e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : {}) }, signal: timeout });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const raw = Array.isArray(data) ? data : (data && (data.data || data.models)) || [];
            return raw.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean);
        } catch (err) {
            listErrors[key] = `${(err && err.message) || err}`.slice(0, 200);
            return [];
        }
    }

    /** The provider's chat models, ranked strongest first: the table's order, then unknown ones alphabetically. */
    function candidatesFor(key) {
        const e = endpoints[key];
        const ids = (listed[key] || []).filter((m) => !NOT_CHAT.test(m));
        const known = PREFERRED[key].filter((m) => ids.includes(m));
        const rest = ids.filter((m) => !known.includes(m)).sort();
        let cands = [...known, ...rest];
        // A provider that listed nothing (or an endpoint with no list, such as a local server) is taken at the model
        // the operator configured. For runtime/compatible/local that model is their explicit choice and leads.
        if (!cands.length && e.model) cands = [e.model];
        else if (e.model && ['runtime', 'compatible', 'local'].includes(key)) cands = [e.model, ...cands.filter((m) => m !== e.model)];
        return cands;
    }

    function pick(tier, cands) {
        if (!cands.length) return null;
        if (tier === 'fast') {
            const small = cands.filter((m) => SMALL.test(m));
            const known = FAST_PREFERRED.find((m) => small.includes(m));
            return known || (small.length ? small[small.length - 1] : cands[cands.length - 1]);
        }
        const strong = cands.filter((m) => !SMALL.test(m));
        return (strong.length ? strong : cands)[0];
    }

    function descriptor(tier, key, model, extra = {}) {
        const av = availability(key);
        return {
            tier, provider: key, model, family: endpoints[key].family, available: av.available,
            ...(av.reason ? { reason: av.reason } : {}), rates: cardFor(key), ...extra,
        };
    }

    /** Resolve one tier from config or from the providers' lists. Never throws: an absent model is unavailable. */
    function resolveNow(tier, { avoidFamily = null } = {}) {
        const pin = parsePin((cfg.tiers || {})[tier]);
        if (pin) {
            const key = pin.provider || order.find((k) => availability(k).available) || order[0];
            if (!PROVIDERS.includes(key)) return { tier, provider: key, model: pin.model, family: key, available: false, reason: `unknown provider "${key}" (one of ${PROVIDERS.join(', ')})` };
            const av = availability(key);
            if (!av.available) return { tier, provider: key, model: pin.model, family: endpoints[key].family, available: false, reason: av.reason };
            if (!pin.model) return { tier, provider: key, model: '', family: endpoints[key].family, available: false, reason: `ACTOR_MODEL_${tier.toUpperCase()} names no model` };
            // A pinned model of the writer's own family is not a second family: for the check, another provider wins
            // when one offers a model. If none does, the pin stands (the verdict says it was not cross-family).
            if (!(avoidFamily && endpoints[key].family === avoidFamily)) return descriptor(tier, key, pin.model);
        }
        // The router is the model layer: the tier's name on it is the policy (or the exact id), and AI says which
        // model actually ran. A pin above wins, so an operator can still move one tier back to a provider of theirs.
        if (routerOn()) return descriptor(tier, AI_PROVIDER, routerModel(tier), { available: true });
        for (const key of order) {
            if (!availability(key).available) continue;
            if (avoidFamily && endpoints[key].family === avoidFamily) continue;
            const model = pick(tier, candidatesFor(key));
            if (model) return descriptor(tier, key, model);
        }
        if (pin) {
            const key = pin.provider || order.find((k) => availability(k).available) || order[0];
            const av = availability(key);
            return { tier, provider: key, model: pin.model, family: endpoints[key].family, available: av.available, ...(av.reason ? { reason: av.reason } : {}) };
        }
        return { tier, provider: order[0] || 'openai', model: '', family: order[0] || 'openai', available: false, reason: `no model is configured for the ${tier} tier` };
    }

    function resolveAll() {
        const out = {};
        for (const tier of TIERS) {
            // The check is the verifier, so by default it is the other family from the one that writes. At call time
            // resolve(tier, { avoidFamily }) narrows it again to the actual writer for this task.
            const opts = tier === 'check' && out.smart ? { avoidFamily: out.smart.family } : {};
            out[tier] = resolveNow(tier, opts);
        }
        return out;
    }

    /** Read every configured provider's model list once, then resolve the tiers from it. */
    function warm() {
        if (!warmPromise) {
            warmPromise = (async () => {
                const keys = order.filter((k) => availability(k).available);
                const lists = await Promise.all(keys.map(async (k) => [k, await listAt(k)]));
                for (const [k, ids] of lists) listed[k] = ids;
                resolved = resolveAll();
                warmed = true;
                if (log && log.log) {
                    const shown = TIERS.map((t) => `${t}=${resolved[t].provider}:${resolved[t].model || '—'}`).join(' ');
                    log.log(`[Actor] model tiers (preference checked ${PREFERRED_CHECKED}): ${shown}`);
                }
                return resolved;
            })();
        }
        return warmPromise;
    }

    /**
     * The descriptor for a tier; it may be unavailable (the caller decides whether that is fatal).
     * `avoidFamily` narrows the choice to a second family (the check). `anyFamily` asks for the tier's normal choice
     * with no narrowing at all (the check's fallback when no second family exists).
     */
    function resolve(tier, opts = {}) {
        if (!TIERS.includes(tier)) throw new ModelError(`unknown model tier "${tier}" (one of ${TIERS.join(', ')})`, { code: 'actor.model.tier' });
        if (opts.anyFamily) return resolveNow(tier, {});
        if (!warmed) return resolveNow(tier, opts);
        if (!opts.avoidFamily) return resolved[tier];
        // A second family is needed (the check): resolve against the lists again, skipping the writer's family.
        return resolveNow(tier, opts);
    }

    // ── OpenVibe.AI (plan L55 C3): the person's own key ────────────────────────────────────────────
    // The model choice of the run in flight. The store is per async context, so every model call of that run —
    // the loop's own, the plan's, the check's — reads it, and no other run's does.
    const choiceStore = new AsyncLocalStorage();
    let aiTokens = null;

    // ── The AI meter (ai-metrics.md) ──────────────────────────────────────────────────────────────
    // The task a model call belongs to rides in an async store set by the task's engine: the id, the task's wall
    // clock and the call number. A call outside a task (a title, a page) is not metered; a call inside one always
    // is, and nothing here may delay or fail it. The client itself lives in server/runtime/ai-meter.js.
    const meterStore = new AsyncLocalStorage();

    /** Run the rest of the work as one task's model calls (the engine wraps a task in this). */
    function withMetering(meta, fn) {
        return meterStore.run({ ...(meta || {}) }, fn);
    }

    function currentMetering() {
        return meterStore.getStore() || null;
    }

    /**
     * An answer's receipt (agents.step@1 1.3.0, plan §AD.17): every model call of a task notes the rung of the ladder
     * that paid for it (allowance: OpenVibe's; key: the person's own provider key; machine: their computer), its model
     * and what it took. Kept on the task's metering context, read by the engine when the turn ends; a call outside a task
     * notes nothing, and a note never delays or fails a call.
     */
    const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,40}$/;
    const TIER_RE = /^[a-z][a-z0-9_-]{0,20}$/;
    // Each note also says the call's tier and why it ended (plan 249, endOfCall/endOfFailure), and the answer carries
    // its own note (RECEIPT_CALL), so the loop can mark the call whose answer the check turned down.
    function noteReceipt(r, rung, provider, at, tier = null) {
        const m = currentMetering();
        if (!m || !Array.isArray(m.receipt) || !r) return;
        try {
            const u = r.usage || {};
            const tokens = Math.max(0, Math.round(Number(u.input) || 0)) + Math.max(0, Math.round(Number(u.output) || 0));
            const p = String(provider || '').toLowerCase();
            const entry = {
                rung, provider: PROVIDER_RE.test(p) ? p : null, model: String(r.resolved_model || r.model || '').slice(0, 200),
                tokens, usd: Math.max(0, Number(r.cost_usd) || 0), ms: Math.max(0, now() - at),
                tier: TIER_RE.test(String(tier || '')) ? tier : null, ended: endOfCall(r),
            };
            // Past 500 calls the oldest is folded into its model's running total, not dropped (receipt-calls.js).
            noteCall(m.receipt, entry);
            r[RECEIPT_CALL] = entry;
        } catch { /* a receipt never fails a call */ }
    }

    /** A call that threw is noted too, with why it ended; it took nothing the receipt's totals count (receiptOf). */
    function noteFailed(err, signal, rung, provider, model, at, tier) {
        const m = currentMetering();
        if (!m || !Array.isArray(m.receipt)) return;
        try {
            const p = String(provider || '').toLowerCase();
            // Through the same bound as an answered call (receipt-calls.js): at the cap it folds the oldest call into its
            // total, so a failure never pushes a counted call off the receipt; a failed call folds only with failed ones.
            noteCall(m.receipt, {
                rung, provider: PROVIDER_RE.test(p) ? p : null, model: String(model || '').slice(0, 200), tokens: 0, usd: 0,
                ms: Math.max(0, now() - at), tier: TIER_RE.test(String(tier || '')) ? tier : null, ended: endOfFailure(err, signal), failed: true,
            });
        } catch { /* a receipt never fails a call */ }
    }

    /** Start one call's record; null (never a throw) when there is no meter, no task or a bad shape. */
    function startMetered({ provider, model, place, streamed }) {
        if (!meter) return null;
        const m = currentMetering();
        if (!m || !m.taskId) return null;
        try {
            m.seq = (Number(m.seq) || 0) + 1;
            return meterLibOf().startCall({
                system: 'actor',
                turn_id: `${m.taskId}:${m.seq}`,
                provider: String(provider || 'unknown').slice(0, 120),
                model: String(model || 'unknown').slice(0, 200),
                operation: 'chat',
                task: m.task || 'actor.task',
                task_id: m.taskId,
                harness: 'openvibe',
                place: place === 'machine' ? 'machine' : 'provider',
                streamed: streamed === true,
                now,
            });
        } catch (err) {
            if (log && log.warn) log.warn('[Actor] AI meter call not started:', (err && err.message) || err);
            return null;
        }
    }

    /** The caller's onDelta, with the first piece of the answer marked on the call (TTFT). */
    function watchFirstToken(call, onDelta) {
        if (!call || typeof onDelta !== 'function') return onDelta;
        let first = false;
        return (text) => {
            if (!first) {
                first = true;
                try { call.firstToken(); } catch { /* a meter never drops a token */ }
            }
            return onDelta(text);
        };
    }

    /** The usage Actor keeps ({ input total, cached, output }) as the meter's uncached-input shape. */
    function meterUsage(usage) {
        const u = usage || {};
        const input = Math.max(0, Number(u.input) || 0);
        const cached = Math.max(0, Number(u.cached) || 0);
        return {
            input: Math.max(0, input - cached),
            output: Math.max(0, Number(u.output) || 0),
            reasoning: Math.max(0, Number(u.reasoning) || 0),
            cache_read: cached,
            cache_write: Math.max(0, Number(u.cache_write) || 0),
        };
    }

    /** End and record a succeeded call: its tools, its tokens, and on the task's last step its whole wall time. */
    function endMetered(call, { usage, toolCalls, taskEnd = false } = {}) {
        if (!call) return;
        try {
            const calls = Array.isArray(toolCalls) ? toolCalls.length : 0;
            for (let i = 0; i < calls; i++) call.tool();
            const m = currentMetering();
            const taskMs = taskEnd && calls === 0 && m && m.startedAt ? Math.max(0, now() - m.startedAt) : null;
            const record = call.end({
                usage: meterUsage(usage),
                outcome: 'succeeded',
                fallbacks: 0,
                ...(taskMs != null ? { task_ms: taskMs } : {}),
            });
            meter.record(record);
        } catch (err) {
            if (log && log.warn) log.warn('[Actor] AI meter record not written:', (err && err.message) || err);
        }
    }

    /** End and record a failed or cancelled call, with its class and never a message. */
    function failMetered(call, err, signal) {
        if (!call) return;
        try {
            const cancelled = Boolean((signal && signal.aborted) || (err && err.code === 'actor.task.cancelled'));
            const record = call.end({
                usage: null,
                outcome: cancelled ? 'cancelled' : 'failed',
                error_class: String((err && err.code) || 'actor.model.failed').slice(0, 60),
            });
            meter.record(record);
        } catch (e) {
            if (log && log.warn) log.warn('[Actor] AI meter record not written:', (e && e.message) || e);
        }
    }

    /** Actor's service token for OpenVibe.AI (audience openvibe.ai). Never a provider key. */
    function aiTokenClient() {
        if (aiTokens) return aiTokens;
        if (!ai.clientSecret) return null;
        aiTokens = serviceAuth.createTokenClient({
            tokenUrl: (config.networkInternalUrl || config.networkUrl) + '/oauth/token',
            clientId: ai.clientId, clientSecret: ai.clientSecret,
            audience: ai.audience, scope: ai.scope, fetchImpl,
        });
        return aiTokens;
    }

    /** The person's own key Actor may use when their allowance is spent: { provider, subject }, or null. */
    async function ownKeyFor(subject) {
        const bare = String(subject || '').replace(/^user:/, '');
        if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(bare)) return null;
        const keys = await allowedKeys(bare).catch(() => null);
        if (!Array.isArray(keys) || !keys.length) return null;
        const names = keys.map((k) => (typeof k === 'string' ? k : k && k.provider)).filter((k) => typeof k === 'string' && k);
        const provider = names.find((k) => k !== 'link') || names.find((k) => k === 'link');
        return provider ? { provider, subject: bare } : null;
    }

    /**
     * The providers the person allowed THIS service to use their own key for, and that they hold a key for: names
     * only, never key material. Null when AI does not say (or does not know) — the person may not have allowed us.
     */
    async function allowedKeys(subject) {
        const tokens = aiTokenClient();
        if (!tokens || !subject) return null;
        try {
            const res = await fetchImpl(trimSlash(ai.url) + '/api/v1/allowed-keys/' + encodeURIComponent(subject), {
                headers: { accept: 'application/json', ...(await tokens.authHeaders()) },
            });
            if (!res.ok) return null;
            const j = await res.json();
            return Array.isArray(j.providers) ? j.providers : null;
        } catch { return null; }
    }

    /**
     * A person's free allowance left today (OpenVibe.AI GET /api/v1/allowance/:subject, a first-party service's read):
     * { tier, unlimited, tokens, used, left, resets_at }, or null when AI is not configured or does not answer. The
     * engine checks a turn fits before it starts one on the free AI (plan §AD.17).
     */
    async function allowanceFor(subject) {
        // Only where model calls go through OpenVibe.AI's router: there a person's allowance pays; Actor's own provider
        // keys draw on nothing of theirs.
        if (!routerOn()) return null;
        const tokens = aiTokenClient();
        const bare = String(subject || '').replace(/^user:/, '');
        if (!tokens || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(bare)) return null;
        try {
            const res = await fetchImpl(trimSlash(ai.url) + '/api/v1/allowance/' + encodeURIComponent(bare), {
                headers: { accept: 'application/json', ...(await tokens.authHeaders()) }, signal: AbortSignal.timeout(4000),
            });
            if (!res.ok) return null;
            const j = await res.json();
            return j && j.allowance && typeof j.allowance === 'object' ? j.allowance : null;
        } catch { return null; }
    }

    // ── OpenVibe.AI's model catalog (PLAN G-P9), behind ACTOR_AI_CATALOG ───────────────────────────
    // GET /v1/models, read with the same service token, for the aliases and exact ids a person may pick. Cached for
    // about five minutes, failures included: a failed read is today's behaviour for the next few minutes, never a
    // broken page or a retry storm.
    let aiCatalogCache = null;   // { at, entries } — entries null when the flag is on but the read failed/legacy
    let aiCatalogInFlight = null;
    const aiCatalogOn = () => Boolean(ai.catalog);   // D11 owner settings: read live

    /** The catalog's entries (aliases first, then exact ids), or null: today's model field, unchanged. */
    async function aiCatalog() {
        if (!aiCatalogOn()) return null;
        const at = now();
        if (aiCatalogCache && at - aiCatalogCache.at < aiCatalogLib.CACHE_MS) return aiCatalogCache.entries;
        if (aiCatalogInFlight) return aiCatalogInFlight;
        aiCatalogInFlight = (async () => {
            let entries = null;
            const tokens = aiTokenClient();
            if (tokens && ai.url) {
                try {
                    const res = await fetchImpl(trimSlash(ai.url) + '/v1/models', {
                        headers: { accept: 'application/json', ...(await tokens.authHeaders()) },
                        signal: AbortSignal.timeout(Math.max(500, cfg.listTimeoutMs || 5000)),
                    });
                    if (res.ok) entries = aiCatalogLib.parse(await res.json());
                } catch (err) {
                    if (log && log.warn) log.warn('[Actor] OpenVibe.AI model catalog:', (err && err.message) || err);
                }
            }
            aiCatalogCache = { at: now(), entries };
            return entries;
        })().finally(() => { aiCatalogInFlight = null; });
        return aiCatalogInFlight;
    }

    /** Run the rest of the work with this person's model choice in force. */
    function withChoice(choice, fn) {
        return choiceStore.run(choice || null, fn);
    }

    /** The choice of the run in flight, or null (today's behaviour). */
    function currentChoice() {
        return choiceStore.getStore() || null;
    }

    /**
     * One call through OpenVibe.AI, on the person's own key (plan L55 C3).
     *
     * Actor sends no key: AI holds it, sealed, and the request names the provider and the person
     * (x-openvibe-credential: <provider>:<subject>, the bare usr_… id AI expects — never "user:usr_…"). AI answers
     * with that key, or refuses: the person has no key for that provider yet, and the message says where to add it.
     */
    async function chatViaAi({ choice, messages, tools, json, maxTokens, signal, onDelta = null, policy = null }) {
        const tokens = aiTokenClient();
        if (!tokens) throw new ModelError('OpenVibe.AI is not configured on this server (no Network client secret)', { code: 'actor.model.unavailable' });
        const base = trimSlash(ai.url);
        let host = base;
        try { host = new URL(base).host; } catch { /* a plain host is fine */ }
        const provider = choice.provider;
        // AI's name for the provider: google is gemini there, and the person's computer is link under either alias.
        const dispatchProvider = aiCredentialProvider(provider);
        const body = {
            model: choice.model || 'openvibe',
            messages,
            ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
            ...(json ? { response_format: { type: 'json_object' } } : {}),
            max_tokens: Math.max(1, Math.min(Number(maxTokens) || 1500, MAX_ALLOWANCE)),
            temperature: 0.2,
            // L37: a wish, not a pin. The provider is the one the person's own key is for, so the wish holds.
            prefer: { provider: dispatchProvider, ...(choice.model ? { model: choice.model } : {}) },
            // The content tier (the Exchange remake's "uncensored"). AI checks the named person's 18+ confirmation
            // before it answers on that tier, and refuses the tier without one.
            ...(policy === 'uncensored' ? { policy: 'uncensored' } : {}),
            // The person the run is for (on_behalf_of): AI's content tier is decided about a person, never about a
            // token, so the name travels with the request.
            ...(choice.subject ? { on_behalf_of: { type: 'user', id: String(choice.subject) } } : {}),
            // The answer streams in (plan L55 C2): AI passes the upstream's pieces on as they arrive.
            ...(onDelta ? { stream: true, stream_options: { include_usage: true } } : {}),
        };
        const timeout = AbortSignal.timeout(ai.timeoutMs || 180_000);
        const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let res;
        try {
            res = await connect(fetchImpl, base + '/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: onDelta ? 'text/event-stream' : 'application/json',
                    ...(await tokens.authHeaders()),
                    // The person's own key for this provider, and who the person is (the bare usr_… id).
                    'x-openvibe-credential': dispatchProvider + ':' + choice.subject,
                },
                body: JSON.stringify(body),
                signal: sig,
            });
        } catch (err) {
            if (signal && signal.aborted) throw new ProviderError('cancelled', { code: 'actor.task.cancelled' });
            throw new ProviderError(err && err.name === 'TimeoutError' ? 'OpenVibe.AI did not answer in time' : 'OpenVibe.AI could not be reached', { code: 'actor.provider.unreachable' });
        }
        let raw = '';
        let answer = null;
        if (!res.ok || !onDelta) {
            raw = await res.text();
            try { answer = JSON.parse(raw); } catch { /* not JSON */ }
        }
        if (!res.ok) {
            const err = (answer && answer.error) || {};
            const code = String(err.code || '');
            const msg = String(err.message || clip(raw, 200) || ('HTTP ' + res.status));
            // No key for that provider yet: the person adds it at AI's own site, where it is sealed.
            if (res.status === 404 && code === 'credential.not_found') {
                throw new ModelError('Add your ' + provider + ' key at ' + host + ' first', { code: 'actor.model.no_own_key' });
            }
            // The person holds the key but has not allowed this service to use it (AI, plan L55 C3): AI's own detail
            // names the page where they allow it, so the person can act on it.
            if (res.status === 403 && code === 'ai.credential_not_allowed') {
                const said = String(msg || '').trim();
                throw new ModelError(said ? said.charAt(0).toUpperCase() + said.slice(1) : 'This service may not use your key yet', { code: 'actor.model.not_allowed' });
            }
            // An exact id AI refuses (PLAN G-P9): shown as that refusal, never retried on another model. AI's own
            // message says why (no such artifact, or one that cannot run this request).
            if ((res.status === 404 && code === 'ai.model_not_found') || (res.status === 400 && code === 'ai.model_unavailable')) {
                throw new ModelError(clip(msg, 300), { code });
            }
            throw new ProviderError('HTTP ' + res.status + ': ' + clip(msg, 300), { status: res.status, upstreamCode: code, code: res.status === 429 ? 'actor.provider.rate_limited' : 'actor.provider.error' });
        }
        if (onDelta) answer = await readStream(res, onDelta, { signal, who: 'OpenVibe.AI' });
        if (!answer) throw new ProviderError('OpenVibe.AI answered with something that is not JSON');
        const first = (answer.choices && answer.choices[0]) || {};
        const message = first.message || { role: 'assistant', content: '' };
        const u = answer.usage || {};
        const usage = { input: u.prompt_tokens || 0, cached: 0, output: u.completion_tokens || 0 };
        // The run disclosure (D3', PLAN G-P9): x_openvibe already carries the cost; resolved_model names the artifact
        // that answered, so this is the model every existing model/cost record and page shows. Absent (the catalog is
        // off on AI), the upstream model name is kept exactly as before.
        const x = answer.x_openvibe && typeof answer.x_openvibe === 'object' ? answer.x_openvibe : {};
        const resolved = typeof x.resolved_model === 'string' && x.resolved_model.trim() ? x.resolved_model.trim() : null;
        return {
            message,
            text: typeof message.content === 'string' ? message.content : '',
            toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
            finish: first.finish_reason || null,
            model: resolved || answer.model || choice.model || 'openvibe',
            resolved_model: resolved,
            // The offer that answered, as AI names it (its provenance): Exchange's chat receipt shows it (plan AD.43 B).
            offer: typeof x.provider === 'string' && x.provider ? x.provider.slice(0, 120) : null,
            usage,
            // AI prices the call (it knows the provider, and whether the person's own key paid for it).
            cost_usd: Number(x.cost_usd) || 0,
        };
    }
    /**
     * One call through OpenVibe.AI's router (ACTOR_AI_ROUTER): a run of ai.complete, Actor's service token, the
     * person's id in on_behalf_of. No provider key is touched here — AI holds the offers, prices and failover.
     *
     * The tier's name (openvibe/economy|balanced|fast|auto|private, or an exact id) is the policy. The answer's
     * model is whatever AI says ran, never the wish.
     *
     * `latency` asks for a class (OpenVibe.AI's classes, plan track BA): 'interactive' (today's default),
     * 'background' (the answer may take minutes) or 'batch' (it may take hours). A caller may only ask for a SLOWER
     * class than the route's own; AI clamps a faster one and says so. The classes live on AI's router, so a call that
     * goes through the person's own key asks for none.
     */
    /**
     * OpenVibe.AI's Decisions API (POST /api/v1/decisions; Actor's engines, 11-16): closed-set questions answered with
     * probabilities, with Actor's service token (ai.run.create). → AI's answer { answers, calibrated, receipt }.
     */
    async function decide(body, { signal = null } = {}) {
        const c = routerClient();
        if (!c) throw new ModelError('OpenVibe.AI is not configured on this server (no Network client secret)', { code: 'actor.model.unavailable' });
        const token = await c.tokens.getToken();
        const res = await fetchImpl(`${trimSlash(ai.url)}/api/v1/decisions`, { method: 'POST', redirect: 'error', signal: signal || undefined,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
        const j = await res.json().catch(() => null);
        if (!res.ok) throw new ProviderError(`OpenVibe.AI decisions: ${clip(String((j && (j.detail || j.title)) || `HTTP ${res.status}`), 300)}`, { status: res.status, code: res.status === 429 ? 'actor.provider.rate_limited' : 'actor.provider.error' });
        if (!j || !j.answers) throw new ProviderError('OpenVibe.AI decisions answered without answers');
        return j;
    }

    /**
     * Pictures (server/faces, 11-16): OpenVibe.AI's ai.image workflow, as the person (on_behalf_of: their allowance, on
     * the image models AI's routing and the admin's setup choose). → { images: [{ b64 } | { url }], cost_usd }.
     */
    async function image({ prompt, n = 1, size = '1024x1024', subject = null, signal = null } = {}) {
        const c = routerClient();
        if (!c) throw new ModelError('OpenVibe.AI is not configured on this server (no Network client secret)', { code: 'actor.model.unavailable' });
        const timeoutMs = 180_000;
        const sig = signal || AbortSignal.timeout(timeoutMs);
        let run;
        try {
            const created = await c.ai.runs.create('ai.image', { prompt: String(prompt || '').slice(0, 4000), n: Math.max(1, Math.min(4, Number(n) || 1)), size,
                ...(ai.maxCostUsd != null ? { max_cost_usd: ai.maxCostUsd } : {}) }, {
                wait: 120_000, ...(subject ? { onBehalfOf: { type: 'user', id: String(subject) } } : {}), options: { cache: false }, signal: sig,
            });
            run = created.run;
            if (!['succeeded', 'cached', 'failed', 'cancelled'].includes(run.status)) run = await c.ai.runs.waitFor(run.id, { timeoutMs, signal: sig });
        } catch (err) {
            if (err instanceof ProviderError || err instanceof ModelError) throw err;
            throw new ProviderError(`OpenVibe.AI: ${String((err && (err.message || err.code)) || 'request failed').slice(0, 300)}`, { status: err && err.status, code: 'actor.provider.error' });
        }
        if (run.status === 'failed' || run.status === 'cancelled') {
            throw new ProviderError(`OpenVibe.AI's picture ${run.status}: ${String((run.error && (run.error.detail || run.error.code)) || run.status).slice(0, 300)}`, { code: 'actor.provider.error' });
        }
        return { images: (run.output && Array.isArray(run.output.images)) ? run.output.images : [], cost_usd: Number(run.usage && run.usage.cost_usd) || 0 };
    }

    async function chatViaRouter({ tier, messages = [], tools = null, json = false, maxTokens = 4000, signal, onDelta = null, subject = null, target = null, latency = null, policy = null }) {
        const c = routerClient();
        if (!c) throw new ModelError('OpenVibe.AI is not configured on this server (no Network client secret)', { code: 'actor.model.unavailable' });
        const input = {
            messages,
            model: (currentChoice() && currentChoice().model) || routerModel(tier),
            ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
            ...(json ? { response_format: { type: 'json_object' } } : {}),
            max_tokens: Math.max(1, Math.min(Number(maxTokens) || 1500, MAX_ALLOWANCE)),
            temperature: 0.2,
            ...(ai.maxCostUsd != null ? { max_cost_usd: ai.maxCostUsd } : {}),
        };
        const body = {
            workflow: 'ai.complete', input,
            ...(subject ? { on_behalf_of: { type: 'user', id: String(subject) } } : {}),
            ...(target ? { target } : {}),
            // The content tier (the Exchange remake's "uncensored"): a control field on the run, never part of the
            // workflow's input. AI checks the named person's 18+ confirmation before it answers on that tier, and
            // refuses the tier without one. A run with no person never asks for it.
            ...(policy === 'uncensored' ? { policy: 'uncensored' } : {}),
        };
        // A slow class may take minutes (background) or hours (batch): the wait and the deadline are longer, and the
        // answer is polled for until it is ready.
        const slow = latency === 'background' || latency === 'batch';
        const timeoutMs = slow ? Math.max(600_000, Number(ai.timeoutMs) || 180_000) : Math.max(5000, Number(ai.timeoutMs) || 180_000);
        // The content tier rides in options.policy: AI reads it as a control field on the run (server/runs.js), the
        // same place the streamed path below puts it on the body it posts itself.
        const options = { cache: false, ...(latency ? { latency } : {}), ...(policy === 'uncensored' ? { policy: 'uncensored' } : {}) };
        body.options = options;   // the streamed path posts this body itself
        const sig = typeof AbortSignal.any === 'function'
            ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)])
            : (signal || AbortSignal.timeout(timeoutMs));
        let run;
        try {
            if (onDelta) run = await routerStream(c, body, { onDelta, signal: sig });
            else {
                const created = await c.ai.runs.create('ai.complete', input, {
                    wait: Math.max(1000, Number(ai.waitMs) || 120_000),
                    ...(subject ? { onBehalfOf: { type: 'user', id: String(subject) } } : {}),
                    ...(target ? { target } : {}), options, signal: sig,
                });
                run = created.run;
                if (!['succeeded', 'cached', 'failed', 'cancelled'].includes(run.status)) run = await c.ai.runs.waitFor(run.id, { timeoutMs, signal: sig });
            }
        } catch (err) {
            if (signal && signal.aborted) throw new ProviderError('cancelled', { code: 'actor.task.cancelled' });
            if (err instanceof ProviderError || err instanceof ModelError) throw err;
            const code = String((err && err.code) || '');
            if (/timeout|deadline|aborted/.test(code)) throw new ProviderError('OpenVibe.AI did not answer in time', { code: 'actor.provider.unreachable' });
            throw new ProviderError(`OpenVibe.AI: ${String((err && (err.message || err.code)) || 'request failed').slice(0, 300)}`, { status: err && err.status, upstreamCode: code, code: 'actor.provider.error' });
        }
        if (run.status === 'failed' || run.status === 'cancelled') {
            const e = (run.error && (run.error.detail || run.error.code)) || run.status;
            throw new ProviderError(`OpenVibe.AI's run ${run.status}: ${String(e).slice(0, 300)}`, { code: String((run.error && run.error.code) || 'actor.provider.error') });
        }
        if (!run.output || !Array.isArray(run.output.choices)) throw new ProviderError('OpenVibe.AI answered without a completion');
        const first = run.output.choices[0] || {};
        const message = first.message || { role: 'assistant', content: '' };
        const u = run.usage || {};
        return {
            message,
            text: typeof message.content === 'string' ? message.content : '',
            toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
            finish: first.finish_reason || null,
            model: run.output.model || (run.provenance && run.provenance.model) || input.model,
            // The offer that answered, as AI names it (its provenance): Exchange's chat receipt shows it (plan AD.43 B).
            offer: run.provenance && typeof run.provenance.provider === 'string' && run.provenance.provider ? run.provenance.provider.slice(0, 120) : null,
            usage: { input: u.tokens_in || 0, cached: u.tokens_cached || 0, output: u.tokens_out || 0 },
            cost_usd: Number(u.cost_usd) || 0,
            // The class the run really took (AI says so; today's AI has no classes and says nothing).
            latency_class: (run && run.latency_class) || null,
        };
    }

    /** A normal hosted turn through Exchange, with the same service token and person attribution. */
    async function chatViaExchange({ tier, messages, tools, json, maxTokens, signal, onDelta, subject, policy }) {
        const c = routerClient();
        if (!c) throw new ModelError('OpenVibe.Exchange is not configured on this server', { code: 'actor.model.unavailable' });
        const body = {
            model: (currentChoice() && currentChoice().model) || routerModel(tier),
            messages,
            ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
            ...(json ? { response_format: { type: 'json_object' } } : {}),
            max_tokens: Math.max(1, Math.min(Number(maxTokens) || 1500, MAX_ALLOWANCE)),
            temperature: 0.2,
            ...(ai.maxCostUsd != null ? { max_cost_usd: ai.maxCostUsd } : {}),
            ...(subject ? { on_behalf_of: { type: 'user', id: String(subject) } } : {}),
            ...(policy === 'uncensored' ? { policy: 'uncensored' } : {}),
            ...(onDelta ? { stream: true, stream_options: { include_usage: true } } : {}),
        };
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(ai.timeoutMs || 180_000)]) : AbortSignal.timeout(ai.timeoutMs || 180_000);
        let res;
        try {
            res = await connect(fetchImpl, `${trimSlash(ai.exchangeUrl || 'https://api.openvibe.exchange')}/v1/chat/completions`, {
                method: 'POST',
                headers: { authorization: `Bearer ${await c.tokens.getToken()}`, 'content-type': 'application/json', accept: onDelta ? 'text/event-stream' : 'application/json' },
                body: JSON.stringify(body), signal: sig,
            });
        } catch (err) {
            if (signal && signal.aborted) throw new ProviderError('cancelled', { code: 'actor.task.cancelled' });
            throw new ProviderError(err && err.name === 'TimeoutError' ? 'OpenVibe.Exchange did not answer in time' : 'OpenVibe.Exchange could not be reached', { code: 'actor.provider.unreachable' });
        }
        if (!res.ok) {
            const answer = await res.json().catch(() => null);
            const err = (answer && answer.error) || {};
            throw new ProviderError(`OpenVibe.Exchange HTTP ${res.status}: ${clip(err.message || err.code || 'request failed', 300)}`, { status: res.status, upstreamCode: err.code, code: res.status === 429 ? 'actor.provider.rate_limited' : 'actor.provider.error' });
        }
        const answer = onDelta ? await readStream(res, onDelta, { signal, who: 'OpenVibe.Exchange' }) : await res.json().catch(() => null);
        if (!answer || !Array.isArray(answer.choices)) throw new ProviderError('OpenVibe.Exchange answered without a completion');
        const first = answer.choices[0] || {};
        const message = first.message || { role: 'assistant', content: '' };
        const u = answer.usage || {};
        const x = answer.x_openvibe || {};
        return {
            message, text: typeof message.content === 'string' ? message.content : '',
            toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
            finish: first.finish_reason || null,
            model: x.resolved_model || answer.model || body.model,
            // The offer that answered, as AI names it (its provenance): Exchange's chat receipt shows it (plan AD.43 B).
            offer: typeof x.provider === 'string' && x.provider ? x.provider.slice(0, 120) : null,
            usage: { input: u.prompt_tokens || 0, cached: 0, output: u.completion_tokens || 0 },
            cost_usd: Number(x.cost_usd) || 0,
            latency_class: null,
        };
    }

    /** The router's streamed run (POST /api/v1/runs?stream=1): `delta` events as they come, then the run. */
    async function routerStream(c, body, { onDelta, signal }) {
        const { response } = await c.client.request({
            method: 'POST', path: '/api/v1/runs', query: { stream: 1, wait: Math.max(1000, Number(ai.waitMs) || 120_000) },
            json: body, responseType: 'response', idempotencyKey: false, retries: 0, signal,
        });
        if (!response || !response.body) throw new ProviderError('OpenVibe.AI sent no stream');
        const decoder = new TextDecoder();
        let buf = '', event = 'message', data = [], run = null, failure = null;
        const take = () => {
            if (!data.length) { event = 'message'; return; }
            const raw = data.join('\n'); data = [];
            const name = event; event = 'message';
            let j = null;
            try { j = JSON.parse(raw); } catch { return; }
            if (name === 'delta' && j && typeof j.text === 'string') { try { onDelta(j.text); } catch { /* the listener's problem */ } }
            else if (name === 'run' && j && j.run) run = j.run;
            else if (name === 'error') failure = j || {};
        };
        for await (const chunk of response.body) {
            buf += decoder.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                let line = buf.slice(0, i); buf = buf.slice(i + 1);
                if (line.endsWith('\r')) line = line.slice(0, -1);
                if (!line) { take(); continue; }
                if (line.startsWith('event:')) event = line.slice(6).trim();
                else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
            }
        }
        if (failure) throw new ProviderError(`OpenVibe.AI: ${String(failure.message || failure.code || 'stream error').slice(0, 300)}`, { code: String(failure.code || 'actor.provider.error') });
        if (!run) throw new ProviderError('OpenVibe.AI ended the stream without the run');
        return run;
    }

    /**
     * One model call. The caller checks the budget first and meters cost_usd after; this layer only prices it.
     *
     * A reasoning model can spend its whole allowance thinking and stop (finish "length") with no answer and no tool
     * call: the person would get nothing for a call they paid for (plan 258). On a call Actor makes straight to a
     * provider, such a call may be made once more with room for the answer (ANSWER_ROOM tokens more; answerRoomFor
     * says when there is room). There is one owner of that retry per call:
     *  - a call OpenVibe.AI serves (a person's own key, the router, Exchange) is never made again here: AI's provider
     *    already makes an empty reasoning call once more with room to finish, so a retry here would nest on it;
     *  - the retry is only made when the caller passes `admit` and it says yes. `admit({ cost_usd, usage, raised })`
     *    is called with the first call's cost once it is paid; the caller counts it and admits the retry against what
     *    its budget has left. No `admit`, no retry.
     * The answer returned carries both calls' cost and usage, and `answer_room` says what happened; its text is the
     * retry's only when that is usable (a blank or a refused retry gives no text). A retry that fails (a refusal, a
     * timeout, a cancel) is thrown with the first call's cost_usd and usage on the error, so no known cost is lost.
     */
    async function chat({ tier = 'smart', messages = null, tools = null, json = false, maxTokens = 4000, signal, avoidFamily = null, provider = null, model = null, onDelta = null, latency = null, subject = null, policy = null, taskEnd = false, admit = null } = {}) {
        // The person's own key (plan L55 C3): every model call of this run goes to OpenVibe.AI with it. That path has
        // no latency class: the classes live on AI's router.
        const choice = currentChoice();
        // A saved provider or target must not take precedence over the private policy.
        if ((tier === 'private' || choice?.model === 'openvibe/private') && (choice?.provider || choice?.target
            || (tier === 'private' && choice?.model && choice.model !== 'openvibe/private'))) {
            throw new ModelError('The chosen route is incompatible with private mode.', { code: 'actor.model.unavailable' });
        }
        // The content tier of the run (one-engine slice): it rides on the choice, so every call of the run answers on
        // that tier. A caller may also name it directly.
        const policyOf = policy || (choice && choice.policy) || null;
        const callAt = now();
        if (choice && choice.provider) {
            // OpenVibe.AI records every call it serves (ai.call.recorded@1) itself: Actor reporting it too would count
            // it twice. Only the calls Actor makes straight to a provider, below, are Actor's to report.
            const call = null;
            await admitRoute(priceOnAi(tier, choice.provider, choice.model || null));
            let r;
            try {
                r = await chatViaAi({ choice, messages, tools, json, maxTokens, signal, onDelta: watchFirstToken(call, onDelta), policy: policyOf });
            } catch (err) {
                failMetered(call, err, signal);
                noteFailed(err, signal, choice.provider === 'link' ? 'machine' : 'key', choice.provider === 'link' ? 'machine' : choice.provider, choice.model, callAt, tier);
                throw err;
            }
            endMetered(call, { usage: r.usage, toolCalls: r.toolCalls, taskEnd });
            noteReceipt(r, choice.provider === 'link' ? 'machine' : 'key', choice.provider === 'link' ? 'machine' : choice.provider, callAt, tier);
            return { ...r, tier, provider: AI_PROVIDER, family: AI_PROVIDER, latency_class: null };
        }
        // The router (the AI layer): the tier names a policy on AI and the person's allowance pays. No provider key.
        if (routerOn() || (choice && choice.model && !choice.provider)) {
            const args = { tier, messages, tools, json, maxTokens, signal, onDelta, subject: subject || (choice && choice.subject), target: choice && choice.target, latency, policy: policyOf };
            // OpenVibe.AI records every call it serves (ai.call.recorded@1) itself: Actor reporting it too would count
            // it twice. Only the calls Actor makes straight to a provider, below, are Actor's to report.
            const call = null;
            args.onDelta = watchFirstToken(call, onDelta);
            await admitRoute(priceOnAi(tier, AI_PROVIDER, (choice && choice.model) || routerModel(tier), { viaRouter: true }));
            let r;
            try {
                r = routerOn() && ai.exchangeRouter && !args.target && !args.latency
                    ? await chatViaExchange(args)
                    : await chatViaRouter(args);
            } catch (err) {
                // The free allowance is spent (OpenVibe.AI's ai.allowance_spent, said as a 402). The owner, 11-17: "all the
                // different methods work interconnected": a key of the person's own that they allowed Actor answers
                // instead, once, before the run fails. A provider key first; their own computer (link) after.
                const automatic = autoRoute(tier, choice, routerModel(tier));
                const own = automatic && allowanceSpent(err) && !(signal && signal.aborted) ? await ownKeyFor(args.subject) : null;
                noteFailed(err, signal, 'allowance', null, args.target || (choice && choice.model) || routerModel(tier), callAt, tier);
                if (own) {
                    // The fallback is a route of its own: priced and admitted before it is sent, never on the strength
                    // of the refused primary. A route the budget cannot pay is not tried.
                    try { await admitRoute(priceOnAi(tier, own.provider, null)); } catch (refused) { failMetered(call, err, signal); throw refused; }
                    try {
                        r = await chatViaAi({ choice: { provider: own.provider, subject: own.subject, model: null }, messages, tools, json, maxTokens, signal, onDelta: args.onDelta, policy: policyOf });
                        endMetered(call, { usage: r.usage, toolCalls: r.toolCalls, taskEnd });
                        noteReceipt(r, own.provider === 'link' ? 'machine' : 'key', own.provider === 'link' ? 'machine' : own.provider, callAt, tier);
                        return { ...r, tier, provider: AI_PROVIDER, family: AI_PROVIDER, own_key: own.provider };
                    } catch (err2) {
                        failMetered(call, err2, signal);
                        noteFailed(err2, signal, own.provider === 'link' ? 'machine' : 'key', own.provider === 'link' ? 'machine' : own.provider, null, callAt, tier);
                        throw err2;
                    }
                }
                failMetered(call, err, signal);
                throw err;
            }
            endMetered(call, { usage: r.usage, toolCalls: r.toolCalls, taskEnd });
            noteReceipt(r, 'allowance', null, callAt, tier);
            return { ...r, tier, provider: AI_PROVIDER, family: AI_PROVIDER };
        }
        await warm();
        // The content tier never reaches a provider directly: the adult tier is OpenVibe.AI's, and AI is the one that
        // checks the person's 18+ confirmation and labels the answer. A run that asks for it and is not on AI is
        // refused, never quietly answered on the standard tier.
        if (policyOf === 'uncensored') {
            throw new ModelError('the uncensored tier runs on OpenVibe.AI, which is not configured on this server', { code: 'actor.tier.unavailable' });
        }
        if (provider && !PROVIDERS.includes(provider)) throw new ModelError(`unknown model provider "${provider}"`, { code: 'actor.model.provider' });
        const d = provider && model ? descriptor(tier, provider, model) : resolve(tier, { avoidFamily });
        if (!d.available) throw new ModelError(d.reason || `no model is available for the ${tier} tier`, { code: 'actor.model.unavailable' });
        await admitRoute(priceRoute(tier, d.provider, d.model));
        // DeepSeek reasons by default, which can spend a short verdict's whole budget on thinking and return no JSON.
        // The check is a short structured call, so its thinking is off; the loop keeps it on.
        const extraBody = d.provider === 'deepseek' && tier === 'check' ? { thinking: { type: 'disabled' } } : null;
        const client = chatClient({ baseUrl: endpoints[d.provider].baseUrl, apiKey: endpoints[d.provider].apiKey, model: d.model, rates: d.rates, fetchImpl, timeoutMs: 180_000, extraBody });
        // One call straight to the provider, recorded, priced and put on the receipt on its own.
        const once = async (allowance, at, end) => {
            const call = startMetered({ provider: d.provider, model: d.model, place: 'provider', streamed: Boolean(onDelta) });
            let r;
            try {
                r = await client({ messages, tools, json, maxTokens: allowance, signal, onDelta: watchFirstToken(call, onDelta) });
            } catch (err) {
                failMetered(call, err, signal);
                noteFailed(err, signal, 'allowance', d.provider, d.model, at, tier);
                throw err;
            }
            endMetered(call, { usage: r.usage, toolCalls: r.toolCalls, taskEnd: end && !reasoningAteAnswer(r) });
            const priced = { ...r, cost_usd: r.cost_usd || priceUsage(d.rates, r.usage || {}), tier, provider: d.provider, family: d.family };
            noteReceipt(priced, 'allowance', d.provider, at, tier);
            return priced;
        };
        const first = await once(maxTokens, callAt, taskEnd);
        const asked = Math.floor(Number(maxTokens)) || 0;
        const raised = answerRoomFor(first, { asked, sent: client.allowanceFor(asked) });
        if (raised == null) return first;
        // `sent` and `sent_raised` are the limits the provider is really given (a reasoning model gets more to think
        // in): what the task tells the person (loop.js answerRoomNotice).
        const room = { asked, raised, admitted: false, answered: false, sent: client.allowanceFor(asked), sent_raised: client.allowanceFor(raised) };
        if (typeof admit !== 'function' || (signal && signal.aborted)) return { ...first, answer_room: room };
        let admitted;
        try {
            admitted = (await admit({ cost_usd: first.cost_usd, usage: first.usage, raised })) === true;
        } catch (err) {
            throw withKnownCost(err, first, room);
        }
        if (!admitted || (signal && signal.aborted)) return { ...first, answer_room: room };
        // The retry is a call of its own on the same route: in a capped run it is sent only when its stated price still
        // fits what is left after the first one.
        try { await admitRoute(priceRoute(tier, d.provider, d.model)); } catch { return { ...first, answer_room: room }; }
        let second;
        try {
            second = await once(raised, now(), taskEnd);
        } catch (err) {
            throw withKnownCost(err, first, { ...room, admitted: true });
        }
        const answered = usableAnswer(second);
        const a = first.usage || {}, b = second.usage || {};
        return {
            ...second,
            // A blank or refused retry is no answer: nothing of it is given as one.
            ...(answered ? {} : { text: '', message: { ...(second.message || { role: 'assistant' }), content: '' } }),
            usage: { input: (a.input || 0) + (b.input || 0), cached: (a.cached || 0) + (b.cached || 0), output: (a.output || 0) + (b.output || 0) },
            cost_usd: (Number(first.cost_usd) || 0) + (Number(second.cost_usd) || 0),
            answer_room: { ...room, admitted: true, answered },
        };
    }

    // ── Budget admission (item 98): every route a call is actually sent on is priced and admitted first ────────
    // The task's engine/loop installs an admission check for its run (withAdmission); chat() asks it right before each
    // dispatch — the explicit choice/own key, the router, a direct provider, and the own-key fallback after a 402 — so the
    // route that is priced is the route that is sent. Outside a run (no check installed) nothing changes.
    const admissionStore = new AsyncLocalStorage();
    function withAdmission(admit, fn) {
        return admissionStore.run(typeof admit === 'function' ? admit : null, fn);
    }
    /**
     * The card a route is admitted on: only what a person typed. The operator's price first, else the published card,
     * field by field as cardFor() meters them; a field nobody typed stays absent (unknown), never $0. For the runtime and
     * compatible endpoints config fills an unset price with 0 for metering, so only the price the operator actually
     * typed (typed*UsdPerMtok) is stated here.
     */
    function statedCard(key) {
        const base = rates[key] || {};
        const own = p[key] || {};
        const typed = (field) => {
            const t = `typed${field[0].toUpperCase()}${field.slice(1)}`;
            return Object.prototype.hasOwnProperty.call(own, t) ? own[t] : own[field];
        };
        const pick = (ownV, baseV) => (ownV !== undefined && ownV !== null ? ownV : baseV);
        return {
            input_usd_per_mtok: pick(typed('inputUsdPerMtok'), base.input_usd_per_mtok),
            output_usd_per_mtok: pick(typed('outputUsdPerMtok'), base.output_usd_per_mtok),
            ...(base.per_call_usd !== undefined ? { per_call_usd: base.per_call_usd } : {}),
        };
    }
    /**
     * A call Actor sends straight to a provider, priced for a capped run: `estimate` from a stated card, or null when
     * nothing here states it (unknown is never an estimate and never free). `free` only when the stated price is exactly
     * zero: a card whose input and output were typed as 0 (a self-hosted model). A missing card or field is unknown,
     * and a capped run does not send it.
     */
    function priceRoute(tier, provider, model) {
        const at = { tier, provider: provider || null, model: model || null };
        const usd = provider ? statedCardUsd(statedCard(provider)) : null;
        if (usd == null) return { ...at, estimate: null, free: false };
        return { ...at, estimate: usd, free: usd === 0 };
    }
    /**
     * A call OpenVibe.AI serves (the router, Exchange, a person's own key, their computer): AI sets its price after the
     * call (a router price, an own-key fee), and no card here states it. Actor's card for a provider prices Actor's own
     * key on that provider, not a person's key through AI, so it is never used for one. Only the person's computer
     * (link) is stated: it costs nothing. Everything else on AI is unknown until AI states a bounded price for it.
     */
    function priceOnAi(tier, provider, model, { viaRouter = false } = {}) {
        const at = { tier, provider: provider || null, model: model || null };
        // A route this server cannot send at all (OpenVibe.AI not configured) is unavailable, not unpriced: it is
        // refused in those words before any price is asked, and nothing is sent either way.
        const reachable = viaRouter ? Boolean(routerOn()) : Boolean(aiTokenClient());
        if (!reachable) return { ...at, estimate: null, free: false, ...AI_UNREACHABLE };
        if (provider === 'link') return { ...at, estimate: 0, free: true };
        return { ...at, estimate: null, free: false };
    }
    /** The route chat() takes for this tier and choice (the same branches, in the same order), priced. */
    function routeOf({ tier, choice = null, provider = null, model = null, avoidFamily = null } = {}) {
        if (choice && choice.provider) return priceOnAi(tier, choice.provider, choice.model || null);
        if (routerOn() || (choice && choice.model && !choice.provider)) return priceOnAi(tier, AI_PROVIDER, (choice && choice.model) || routerModel(tier), { viaRouter: true });
        let d = null;
        try { d = provider && model && PROVIDERS.includes(provider) ? descriptor(tier, provider, model) : resolve(tier, { avoidFamily }); } catch { d = null; }
        if (!d) return { tier, provider: null, model: null, estimate: null, free: false };
        // chat() refuses a direct route with no model before it prices it: the route says so too.
        if (!d.available) return { ...priceRoute(tier, d.provider, d.model), available: false, code: 'actor.model.unavailable', reason: d.reason || `no model is available for the ${tier} tier` };
        return priceRoute(tier, d.provider, d.model);
    }
    /** Ask the run's admission check about one route; refused → a budget error and nothing is sent. */
    async function admitRoute(route) {
        // A route that cannot be sent is refused as unavailable, in the words its dispatch would use; no admission asked.
        if (route && route.available === false) throw new ModelError(route.reason, { code: route.code || 'actor.model.unavailable' });
        const admit = admissionStore.getStore();
        if (!admit) return;
        let ok = false;
        try { ok = Boolean(await admit(route)); } catch { ok = false; }
        if (ok) return;
        const where = `${route.tier || ''} call on ${route.provider || 'the model'}`.replace(/\s+/g, ' ').trim();
        const unpriced = route.estimate == null && route.free !== true;
        throw Object.assign(new ModelError(unpriced
            ? `the price of this ${where} is not known here, and a task with a budget only sends calls whose price is known`
            : `the task's budget cannot pay for this ${where}`, { code: 'actor.budget.exceeded' }), { unpriced });
    }

    /**
     * What one call would be expected to cost, priced on the route chat() would take for it now (the explicit choice or
     * own key, the router, a pin or a direct provider). Pure: it reads no remote state — the own-key fallback is priced
     * only when a 402 actually sends the call there (chat() admits that route itself).
     */
    async function estimateCall({ tier, choice = undefined } = {}) {
        const effChoice = choice !== undefined ? choice : currentChoice();
        return routeOf({ tier, choice: effChoice });
    }

    /** GET /api/v1/agents: the model each tier resolves to, and every model the keys reach (sync after warm). */
    function tierList() {
        const all = warmed ? resolved : resolveAll();
        return TIERS.reduce((out, tier) => {
            const d = all[tier];
            out[tier] = { provider: d.provider, model: d.model, family: d.family, available: d.available, ...(d.reason ? { reason: d.reason } : {}) };
            return out;
        }, {});
    }

    function modelList() {
        const out = [];
        const seen = new Set();
        const add = (key, model) => {
            const id = `${key}:${model}`;
            if (seen.has(id)) return;
            seen.add(id);
            out.push({ provider: key, model, family: endpoints[key].family });
        };
        for (const key of order) for (const model of candidatesFor(key)) add(key, model);
        // The router: each tier's name on AI (a policy or a pin), so the listing says what this server can reach.
        if (routerOn()) for (const tier of TIERS) add(AI_PROVIDER, routerModel(tier));
        // A tier the operator pinned is reachable whether or not the provider's list mentions it.
        for (const value of Object.values(cfg.tiers || {})) {
            const pin = parsePin(value);
            if (!pin || !pin.model) continue;
            const key = pin.provider || order.find((k) => availability(k).available) || order[0];
            if (!PROVIDERS.includes(key) || !availability(key).available) continue;
            add(key, pin.model);
        }
        return out;
    }

    /**
     * The latency class a call here may ask for (OpenVibe.AI's classes, plan track BA): 'batch' when the call goes
     * through AI's router (the classes live there), 'background' when it does not — the client's own key answers
     * with no class of its own.
     */
    function latencyClass() {
        return routerOn() ? 'batch' : 'background';
    }

    return {
        warm, chat, decide, image, resolve,
        // Whether the Decisions API can be asked here at all (OpenVibe.AI configured with Actor's client secret): the
        // router asks it only then, and otherwise sorts a task as before without an extra step.
        decideReady: () => Boolean(routerOn()), tierList, modelList, resolveAll, withChoice, currentChoice, allowedKeys, allowanceFor, ownKeyFor, aiCatalog, latencyClass, estimateCall, withAdmission,
        withMetering, currentMetering,
        tierConfig: cfg, PREFERRED, PREFERRED_CHECKED, TIERS,
        get warmed() { return warmed; },
        listErrors: () => ({ ...listErrors }),
    };
}

module.exports = { connect, createModels, statedCardUsd, reasoningAteAnswer, usableAnswer, endOfCall, endOfFailure, RECEIPT_CALL, answerRoomFor, MAX_ALLOWANCE, ANSWER_ROOM, ModelError, parsePin, PREFERRED, PREFERRED_CHECKED, TIERS, PROVIDERS, AI_PROVIDER, LATENCY_CLASSES };
