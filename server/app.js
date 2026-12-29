'use strict';

/**
 * OpenVibe.Actor — OpenVibe's own agent and the router for agent work (plan T17, ADR-044). Express app factory;
 * server/index.js listens, tests build their own instance with a temp database and mock neighbours.
 *
 *   /, /agents, /docs, /tasks, /tasks/:id, /updates   the pages (http/pages.js)
 *   /api/v1/*                                         the task API (http/api.js)
 *   /auth/*                                           Network SSO with PKCE (auth/sso.js)
 *   /api/health, /api/ready, /release.json, /metrics (loopback only)
 */
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const contracts = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');

const configLib = require('./config');
const { openStore } = require('./db');
const { createKeyStore } = require('./auth/keys');
const { createSso } = require('./auth/sso');
const catalog = require('./agents/catalog');
const { createAdapters } = require('./agents/adapters');
const { createLive } = require('./agents/live');
const { createModels } = require('./runtime/models');
const createAiCatalogConfig = require('./ai-catalog-config').create;
const { createRegistry } = require('./runtime/tools');
const { createLoop } = require('./runtime/loop');
const { createStats } = require('./runtime/stats');
const { createEngine } = require('./tasks/engine');
const { createTriggers } = require('./triggers/service');
const { createWebhooks } = require('./tasks/webhooks');
const { createChatClient } = require('./chat/client');
const { createLocalSignIn } = require('./auth/local');
const { ids: contractIds } = require('openvibe-contracts');

/** A self-hosted Actor needs its owner and its secrets (scripts/selfhost-init.js writes them); it refuses to start without. */
function checkSelfHosted(config) {
    const sh = config.selfHosted;
    const missing = [];
    if (!contractIds.isSubjectId('user', sh.ownerSubject)) missing.push('ACTOR_OWNER_SUBJECT (a usr_… id)');
    if (!/^scrypt\$/.test(sh.passwordHash)) missing.push('ACTOR_OWNER_PASSWORD_HASH');
    if (String(sh.ownerToken).length < 32) missing.push('ACTOR_OWNER_TOKEN (32+ characters)');
    if (String(sh.sessionSecret).length < 32) missing.push('ACTOR_SESSION_SECRET (32+ characters)');
    if (missing.length) throw new Error(`ACTOR_SELF_HOSTED=1 needs ${missing.join(', ')}: run \`npm run selfhost:init\` (docs/self-host.md)`);
}
const { createChatAsks } = require('./chat/asks');
const timeline = require('./agents/timeline');
const { createTask } = require('./tasks/create');
const { createWebhookPoster } = require('./net/webhook-post');
const { createTaskStream } = require('./tasks/stream');
const { createPrincipal } = require('./http/principal');
const { createApi } = require('./http/api');
const resourceIndex = require('./registry/resource-index');
const { createPageRoutes } = require('./http/pages');
const { createChatPages } = require('./http/chat-pages');
const { createAgentPages } = require('./http/agent-pages');
const { createConsolePages } = require('./http/console-pages');
const { createMemoryPages } = require('./http/memory-pages');
const { createSkillPages } = require('./http/skills-pages');
const { createConnectionsPages } = require('./http/connections-pages');
const { createA2APages } = require('./http/a2a-pages');
const { createAgentMail } = require('./mail/service');
const { createConnectors } = require('./connections/service');
const { createNotifier } = require('./notify/client');
const { createReportClient } = require('./report');
const agentCards = require('./notify/agent-card');
const { createActorReadiness } = require('./observability');
const { createCallerLimits } = require('./http/caller-limits');
const accountDataLib = require('./identity/account-data');
const { createNetworkSender } = require('openvibe-sdk/account-data');
const { assetVersion, send } = require('./render/layout');
const { html } = require('./render/html');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;
const { createHttpTelemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink } = require('openvibe-sdk/telemetry');

/**
 * opts: config, store, now (clock), fetchImpl (Network), providerFetch (model providers and OpenVibe services), log,
 * limitsNow, callerLimits (false: count nobody, tests only), valkey, adapters (tests: stand-in agents),
 * accountSend (a stand-in for Network's internal routes; tests only), webhookPost (a stand-in for the guarded webhook
 * poster; tests only), bot ({ robots, computers }: stand-ins for the Console's OpenVibe.Bot reads; tests only),
 * notifier (a stand-in for Network notifications; tests only)
 */
const { createSharing } = require('./sharing');
const { setSharing } = require('./tasks/create');

async function createApp(opts = {}) {
    const config = opts.config || configLib.load();
    const log = opts.log || console;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const s = opts.store || await openStore(config, { now: opts.now, log });

    const keys = createKeyStore({ config, fetchImpl, log });
    // D11 owner settings (actor.ai): the catalog switch reads through the store, env pins winning.
    const aiCatalogConfig = await createAiCatalogConfig({ db: s.db, keys, config, env: opts.env || process.env, log });
    Object.defineProperty(config.ai, 'catalog', { enumerable: true, configurable: true, get: () => aiCatalogConfig.get('catalog') });
    config.agentUiSetting = () => aiCatalogConfig.get('agentRuns');
    // A self-hosted Actor signs its one owner in itself (auth/local.js); otherwise OpenVibe.Network does (auth/sso.js).
    if (config.selfHosted.on) checkSelfHosted(config);
    const sso = config.selfHosted.on ? createLocalSignIn({ config, now: s.now }) : createSso({ config, keys, fetchImpl, now: s.now, log });
    // openvibe.expert (plan §D item 6): its own sign-in client, used only for requests to that host (http/expert-host.js).
    const { expertHostOf, isExpertRequest, createExpertHost } = require('./http/expert-host');
    const expertHost = config.selfHosted.on ? null : expertHostOf(config);
    const expertSso = expertHost ? createSso({
        config: { ...config, baseUrl: config.expert.baseUrl, oauth: { ...config.oauth, clientId: config.expert.clientId, clientSecret: config.expert.clientSecret, redirectUri: `${config.expert.baseUrl}/auth/callback` } },
        keys, fetchImpl, now: s.now, log,
    }) : null;
    const onExpert = (req) => Boolean(expertSso) && isExpertRequest(req, expertHost);
    const stream = createTaskStream({ log });
    const providerFetch = opts.providerFetch || globalThis.fetch;
    // One AI meter for the process (ai-metrics.md): Actor's own model calls are sent to AI's usage route; it is off
    // in a drill and in tests, and without a Network client secret. It never fails or blocks a model call.
    const aiMeter = opts.aiMeter !== undefined ? opts.aiMeter : require('./runtime/ai-meter').createAiMeter({ config, fetchImpl: providerFetch, log });
    // One memory (plan §V.1, 11-23): the person's own notes in OpenVibe.AI's store; off in tests, drills and self-hosted.
    require('./memory').setPersonStore(opts.personStore !== undefined ? opts.personStore : require('./memory/person').createPersonStore({ config, fetchImpl: providerFetch, log }));
    // Actor v2: one model layer (tiers), one tool registry (every module in runtime/tools) and one loop. The tools
    // are validated strictly in tests, leniently in production; the model lists are read once at boot.
    const models = opts.models || createModels({ config, rates: catalog.RATES, fetchImpl: providerFetch, log, meter: aiMeter });
    const registry = opts.registry || createRegistry({ log, strict: config.nodeEnv === 'test', fetchImpl: providerFetch });
    await models.warm().catch((err) => log.warn('[Actor] model listing failed:', err && err.message));
    // Live per-tool/per-model numbers (stage V2-10), one aggregate over actor_spans cached for 5 minutes: the brain's
    // step choice (V2-8) reads the same object the public /api/v1/stats routes do. Created before the loop, which
    // passes it to the bandit.
    const stats = opts.stats || createStats({ store: s, log });
    // Durable runs (stage V2-9): one checkpoint after every step, sealed under ACTOR_CHECKPOINT_KEY. Off without a
    // valid key, in which case a restart fails a running task as before. The loop writes them; the engine reads the
    // last one at boot or for a fork.
    const checkpoints = opts.checkpoints || require('./runtime/checkpoints').createCheckpoints({ store: s, config, log, now: s.now });
    // The files and charts a task makes live in Actor's own PostgreSQL, private to the task's owner (stage V2-4), so
    // the loop needs the store, not a Media client.
    // The connections of a person (stage V2-11): MCP servers and A2A agents, and the tools a run may offer because
    // of them. Every request they make goes through the egress guard (server/net/guarded-request.js).
    const connectors = opts.connectors || createConnectors({ store: s, config, log, guard: opts.guard || {} });
    const projects = opts.projects || require('./identity/projects').createProjects({ config });
    // Sandbox skills (plan HO8, ADR-060): their code bytes live in Media, private to Actor's tenant, and a tool run
    // is one OpenVibe.Run function job as the person. Both are off without their service URL and Actor's secret.
    const skillRun = opts.skillRun || require('./skills/run').createSkillRun({ config, projects, fetchImpl: providerFetch, log });
    const media = opts.media || require('./media/client').createMedia({ config, fetchImpl: providerFetch, log });
    // Specialists (plan §AD.25): Design's brief and tools on the same loop.
    const specialists = opts.specialists || require('./specialists').createSpecialists({ config, log, guard: opts.guard || {} });
    const loop = opts.loop || createLoop({ config, models, registry, log, store: s, stats, checkpoints, connectors, skillRun, media, specialists });
    const adapters = opts.adapters || createAdapters({ config, rates: catalog.RATES, fetchImpl: providerFetch, log, models, agentCard: (taskId) => agentCards.cardForTaskId(s, taskId) });
    // Task webhooks (plan T17): the only connections to an address a caller chose, through server/net/webhook-post.js.
    // A webhook naming a project secret (ADR-056) is signed by OpenVibe.Network (server/net/secret-signer.js).
    const signer = opts.secretSigner || require('./net/secret-signer').createSecretSigner({ config, fetchImpl });
    const webhooks = createWebhooks({
        s, config, now: s.now, log, signer,
        post: opts.webhookPost || createWebhookPoster({ userAgent: `OpenVibe.Actor/${VERSION} (+https://openvibe.actor/docs#webhooks)`, timeoutMs: config.webhooks.timeoutMs }),
    });
    // Network notifications ("tell me when it's done"): off without a client secret, never able to fail a task.
    const notifier = opts.notifier || createNotifier({ config, fetchImpl, log });
    // The person's computers (made below) reach the engine through a getter: its route to their own computer (plan §AD.17).
    const engine = createEngine({ config, s, adapters, stream, webhooks, now: s.now, log, models, loop, notifier, registry, checkpoints, computersOf: () => computers, connectors, reportClient: opts.reportClient || (config.sessionReports ? createReportClient({ config, fetchImpl, log }) : null) });
    // Triggers (plan §12 A-4): a Watch subscription the person owns, its card in the thread, and the run back as an
    // assignment root at the trigger's level. The engine reports every task state so the card's streak stays true.
    const triggers = opts.triggers || createTriggers({ s, config, engine, webhooks, stream, now: s.now, log, fetchImpl: providerFetch });
    engine.setTriggers(triggers);
    // Waits (plan A2): a wait is a record, not a running loop. The module owns the rows, the matcher, the loop
    // guard and the deadline; the engine parks a run and resumes it when the wait ends.
    const waits = opts.waits || require('./waits').createWaits({
        s, config, log, now: s.now, engine, fetchImpl,
        events: opts.eventsClient || require('./waits/events').createEventClient({ config, port: config.port, secret: (config.events.secrets || [])[0] || '', log }),
    });
    engine.setWaits(waits);
    const principal = createPrincipal({ config, keys });
    // Ask Actor from chat (chat/asks.js): chat.message.created through the events consumer below, replies through Chat.
    const chatClient = opts.chatClient || createChatClient({ config, fetchImpl });
    const chatAsks = createChatAsks({ s, config, chat: chatClient, now: s.now, log,
        createTask: (args) => createTask({ s, config, engine, webhooks, ...args }) });
    // Each personal agent's run that passed its check also goes to its owner's Vibe chat (agents/vibe-deliver.js).
    const vibeDelivery = require('./agents/vibe-deliver').createVibeDelivery({ s, config, chat: chatClient, log });
    // The one sharing system (design 2026-11-06): an agent's run is its owner's until the Share sheet says otherwise.
    const sharing = opts.sharing || createSharing({ db: s.db, config, fetchImpl, log });
    setSharing(sharing);
    // Session reports resolve each ended task's effective sharing audience here (item 30).
    engine.setSharing(sharing);
    // The person's computers (agents/computers.js): one adapter for the task's still proxy, made here so a test can
    // stand Bot/Run in (opts.bot.computers) exactly as the Console pages do.
    const computers = (opts.bot && opts.bot.computers) || require('./agents/computers').createComputers({ config, fetchImpl: providerFetch, log });
    // An agent's money (plan HO7): the client that pays a tip through OpenVibe.Tips with the person's own token.
    const tips = require('./agents/spend').createTips({ config, fetchImpl });
    // OpenVibe.Live: a view ticket for an agent desk's private stream, minted with the person's own token.
    const live = opts.live || createLive({ config, fetchImpl });
    // An agent answers the mail sent to its own address (track HO6): the consumer below takes the event, the engine
    // reports each run's end back here, and the approvals decide() asks it to send an approved draft.
    const ctx = { config, s, keys, aiCatalogConfig, sso, stream, adapters, engine, webhooks, principal, projects, log, chatAsks, vibeDelivery, models, aiMeter, registry, loop, notifier, stats, checkpoints, connectors, waits, sharing, computers, live, triggers, skillRun, media, tips };
    const fabricMail = require('./mail/client').createMailClient({ config, fetchImpl: opts.mailFetch || fetchImpl, tokens: opts.mailTokens || null });
    ctx.fabric = require('./fabric/service').createFabric({ s, log, enabled: !!config.fabric?.enabled, readMail: async (args) => {
        const out = await fabricMail.getMessage(args);
        if (!out.ok) throw new Error('Fabric Mail Source read unavailable');
        return out.data;
    }, // The public Feed's newest posts from Network (feed.item@1), with no one's token (fabric/feed-read.js).
    readFeed: require('./fabric/feed-read').createFeedReader({ fetchImpl, networkUrl: config.networkInternalUrl || config.networkUrl }) });
    ctx.day = require('./day').createDay(ctx);
    engine.setDay(ctx.day);
    ctx.agentMail = opts.agentMail || createAgentMail({ config, s, engine, webhooks, notifier, triggers, log, mailFetch: opts.mailFetch || null, mailTokens: opts.mailTokens || null });
    engine.setMailReplies((task) => ctx.agentMail.answered(task));
    // The fabric's executor and model adapters (plan S4): work only moves while the owner switch is on, and the job
    // below drains it. A run's end comes back here as an agent.report@1 on its Ticket.
    ctx.fabricAdapters = require('./fabric/adapters').createFabricAdapters({ s, config, fabric: ctx.fabric, models, ctx, log, chat: chatClient, mail: fabricMail });
    engine.setFabric(ctx.fabricAdapters.onTaskState);
    // The skills registry (plan HO2, ADR-058): OpenVibe's own skills are documents in the repository (skills/), and
    // each one is scanned before it is offered. The seed publishes them as listings of publisher kind 'openvibe'.
    ctx.skills = require('./skills');
    await require('./skills/seed').seed(s, { log, media });
    // OpenVibe's own Experts (plan §D item 10): the blueprints in experts/, published as public versions of service:actor.
    await require('./agents/stock').seed(s, { log });

    // Account export and deletion (ADR-033, ./identity/account-data.js): the two tables that hold a person's rows.
    // The sender posts to Network's internal export/deletion routes with this service's own client-credentials token;
    // a test injects a stand-in through opts.accountSend.
    const accountData = accountDataLib.create({ db: s.db, log });
    // Without a client secret the service has no way to push a part or a confirmation: the route still answers
    // (bad signature, a forwarded request, no secret), and an event that really arrives asks Events to retry.
    const accountSend = opts.accountSend || (config.oauth.clientSecret
        ? createNetworkSender({ networkInternalUrl: config.networkInternalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl })
        : async () => { throw new Error('OV_OAUTH_CLIENT_SECRET is not set: Actor cannot answer account events'); });
    ctx.accountData = accountData;
    ctx.accountSend = accountSend;

    const app = express();
    // The client's address is the trusted one (the proxy in front of us says who the client is), so a visitor is
    // the visitor and not the proxy. Set before anything reads it.
    app.set('trust proxy', config.trustProxy);
    // Server request analytics to Network's P1 ingest (server/analytics.js, plan-analytics-1219 P1): created once at
    // boot from ANALYTICS_INGEST_URL. Unset (tests, drills, not yet turned on) -> null, nothing mounted, nothing sent.
    // It is mounted before the routes on purpose: every request this service answers is counted, /openapi.json
    // included. openvibe.expert is served from this process too, and its pages are not Actor's traffic: they are
    // not counted.
    const analytics = opts.analytics !== undefined ? opts.analytics : require('./analytics').createAnalyticsCollector({ config, fetchImpl, log, env: opts.env || process.env });
    if (analytics) app.use((req, res, next) => (onExpert(req) ? next() : analytics(req, res, next)));
    ctx.analytics = analytics;
    aiCatalogConfig.mount(app);
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('actor');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    const release = require('openvibe-shared/release').createRelease({ service: 'actor', root: path.join(__dirname, '..') });
    require('./render/layout').setRelease(release.release);
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'actor', release: release.release });
    app.locals.metrics = metrics.registry;
    // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
    // class each flush, stored in this service's telemetry_samples table; /shared, health, readiness and /metrics make
    // none. server/index.js flushes it on stop and keeps the table to 14 days.
    ctx.telemetry = createHttpTelemetry({ service: 'actor', sink: opts.telemetrySink || createPgTelemetrySink({ db: s.db, log }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
    app.use(ctx.telemetry.middleware());
    app.locals.ctx = ctx;
    const valkey = opts.valkey !== undefined ? opts.valkey : (config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix, log }) : null);
    ctx.valkey = valkey;
    ctx.limits = createCallerLimits({ config, now: opts.limitsNow || (() => Date.now()), registry: metrics.registry, log, enabled: opts.callerLimits !== false, valkey });

    app.use(contracts.http.middleware());
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                // The OpenVibe Frame (theme-loader, navbar, footer) comes from the Network; the inline init is ours.
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://static.cloudflareinsights.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
                fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
                imgSrc: ["'self'", 'data:', 'blob:', 'https://openvibe.network', 'https://openvibe.media'],
                // The feed's preview videos (ov-home.js watchPreview, the menu's Feed): without media-src, default-src 'self' refused them (2026-11-20).
                mediaSrc: ["'self'", 'blob:', 'https:'],
                // The navbar's Messages count asks Chat (openvibe-shared 4.130.0).
                connectSrc: ["'self'", 'https://openvibe.chat', 'https://openvibe.network', 'https://openvibe.media', 'https://cloudflareinsights.com', 'https://openvibe.events'],
                // Bot's watch links: a chat turn frames the desk the agent works on, live (plan L55 C1b).
                frameSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.chat', ...(() => { try { return [new URL(config.services.botPublicUrl).origin]; } catch { return []; } })(), ...(() => { try { return [new URL(config.services.livePublicUrl).origin]; } catch { return []; } })()],
                frameAncestors: ["'none'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'", 'https://openvibe.network'],
            },
        },
        frameguard: { action: 'deny' },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'same-site' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    }));
    const taskView = require('./task-view/routes').createTaskView(ctx, { fetchImpl });
    app.use(taskView.embed); // Cookie-free: before cookie parsing and SSO.
    app.use(cookieParser());

    // ── Machine endpoints ───────────────────────────────────
    app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'openvibe-actor', version: VERSION, tasks: engine.status(), streams: stream.status().streams }));
    release.mount(app, { registry: metrics.registry });
    const readiness = createActorReadiness({ s, config, engine, release: release.release, valkey, sso });
    app.get('/api/ready', readiness.handler);

    // openvibe.expert's paths onto Actor's Experts pages (a no-op without the expert client's secret).
    if (expertSso) app.use(createExpertHost({ config }));

    // ── Who is asking (verified offline; refreshed when expired) ──
    const ssoMiddleware = sso.middleware();
    const expertMiddleware = expertSso ? expertSso.middleware() : null;
    app.use((req, res, next) => (onExpert(req) ? expertMiddleware : ssoMiddleware)(req, res, next));

    // ── Sign-in (OAuth2 + PKCE client of OpenVibe.Network) ──
    // /auth/me is the navbar's who-is-signed-in read on every page, so it is not counted with sign-ins: 60 page views in 15 minutes made a signed-in visitor look signed out.
    app.use('/auth/', rateLimit({ windowMs: 15 * 60_000, limit: 60, skip: (req) => req.path === '/me' || req.path === '/navbar-token', standardHeaders: true, legacyHeaders: false }));
    const ssoRoutes = sso.routes();
    const expertRoutes = expertSso ? expertSso.routes() : null;
    app.use('/auth', (req, res, next) => (onExpert(req) ? expertRoutes : ssoRoutes)(req, res, next));
    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'actor', service: 'actor', host: 'openvibe.actor', name: 'OpenVibe.Actor', profile: 'ugc' })); }

    // ── OpenVibe.Events → this service (loopback only) ──────
    // network.account.export_requested and network.account.deleted (ADR-033), answered by the SDK's consumer. It
    // reads the raw body itself, so it is mounted before any body parser (there is none above it), and nginx answers
    // 404 for /internal/ so this is reachable only on 127.0.0.1.
    // chat.message.created goes to chat/asks.js (ask Actor from chat); anything else is acknowledged and ignored.
    app.use('/internal/events', accountData.consumer({ secrets: config.events.secrets, send: accountSend, log,
        // A chat message asks Actor a question; anything else may wake a wait (plan A2).
        onEvent: async (ev) => {
            const intake = await ctx.fabric.onEvent(ev);
            if (intake.length) return 'fabric';
            return (ev.event_type === 'chat.message.created' ? chatAsks.onEvent(ev)
            // The agent's steps (design 2026-11-07): every mode publishes agent.step.* with the person's subject.
            : String(ev.event_type || '').startsWith('agent.step.') ? timeline.onEvent(ctx.s, ev)
            // A letter at an agent's own address (track HO6): that agent answers it, with the mail as data.
            : ev.event_type === 'mail.agent_inbox.received' ? ctx.agentMail.onEvent(ev)
            : waits.onEvent(ev));
        } }));

    // ── Static assets (content-hashed ?v= → immutable) ──────
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── API ─────────────────────────────────────────────────
    app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: Number(process.env.ACTOR_API_RATE_LIMIT_PER_MIN) || 240, standardHeaders: true, legacyHeaders: false, handler: (req, res) => contracts.http.sendProblem(res, 429, 'rate_limited', { detail: 'too many requests from this address; retry shortly', ctx: req.ov }) }));
    // ── /api/v1/run/:id/share — the one Share sheet's API (openvibe-sdk/share) ──
    // GET/PUT .../share, .../share/requests, .../share/transfer[/accept|decline|cancel], GET /api/v1/share/people
    // and /api/v1/shared-with-me. Access is still decided by canView on every read path; the router answers only
    // its own paths.
    {
        const shareApi = express.Router();
        shareApi.use(sharing.shares.router({
            service: 'actor',
            authenticate: (req) => sharing.shareViewer(req.viewer),
            describe: sharing.describe,
        }));
        const SHARE_PATH = /^\/api\/v1\/(?:shared-with-me$|share\/people$|[^/]+\/[^/]+\/share(?:\/|$))/;
        app.use((req, res, next) => (SHARE_PATH.test(req.path) ? shareApi(req, res, next) : next()));
    }
    // Expire members and transfers and send queued share events/notifications. Unref'd: it never holds a test open.
    if (opts.startSharingWorker !== false) {
        const timer = setInterval(() => { sharing.work().catch(() => { /* logged inside */ }); }, 15_000);
        if (timer.unref) timer.unref();
        app.locals.sharingTimer = timer;
    }
    // OpenVibe.Services reads Actor's task index through a first-party service token on loopback.
    app.use('/api/v1/resources', require('./registry/resource-control').router(ctx));
    app.use('/api/v1/resources', resourceIndex.router(ctx));
    app.use('/api/v1/fabric', require('./fabric/api').createRoutes(ctx));
    app.use('/api/v1', createApi(ctx));
    // The connectors (plan §Z.6): the person's own switches (/me/connectors) and the owner's (/admin/connectors).
    app.use('/api/v1', require('./http/connector-api').createConnectorApi(ctx));
    app.use('/api/v1', require('./http/run-policy-api').createRunPolicyApi(ctx));
    // Engines and comparisons (11-16): the ways a task can be worked, swapped and compared side by side.
    app.use('/api/v1', require('./compare/routes').createCompareApi(ctx));
    // Faces: pictures for your Actor and your agents (11-16).
    app.use('/api/v1', require('./faces/routes').createFacesApi(ctx));
    app.use(require('./faces/routes').createFacesPages(ctx));
    // A2A (stage V2-11): another agent hands Actor a task. The card is /.well-known/agent.json, below.
    app.use(createA2APages(ctx));
    app.use('/api', (req, res) => contracts.http.sendProblem(res, 404, 'route.not_found', { detail: 'No such API route', ctx: req.ov }));

    // ── Pages ───────────────────────────────────────────────
    app.use(rateLimit({ windowMs: 60_000, limit: Number(process.env.ACTOR_RATE_LIMIT_PER_MIN) || 300, standardHeaders: true, legacyHeaders: false }));
    app.use(createAgentPages(ctx));
    // The Experts (plan §D): the gallery, an Expert's page and its install screen; openvibe.expert sends its paths here.
    // Your own Experts first: /experts/mine and /experts/new are theirs, not an Expert's id.
    app.use(require('./http/expert-make-pages').createExpertMakePages(ctx));
    app.use(require('./http/expert-pages').createExpertPages(ctx));
    app.use(createMemoryPages(ctx));
    app.use(createSkillPages(ctx));
    app.use(require('./http/compare-pages').createComparePages(ctx));
    app.use(createConnectionsPages(ctx));
    app.use(createConsolePages(ctx, opts.bot || {}));
    // The owner's console (plan §Z.6): the connectors, for the owner of this site only.
    app.use(require('./http/owner-pages').createOwnerPages(ctx));
    app.use(createChatPages(ctx, opts.bot || {}));
    const pageRoutes = createPageRoutes(ctx);
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and the Markdown twins of the public
    // pages. The pages themselves keep their own routes — a signed-in visitor's account bar and task box are
    // theirs — so only the manifest and twin requests reach this mount; the pages advertise the twin themselves.
    // A task page is behind a person's token: renderPublicPage deliberately returns null for it.
    // The agent card (stage V2-11): the shared OpenVibe manifest plus the A2A half - the skills another agent may
    // ask for and the auth a caller needs (a Network service token with actor.a2a.task, acting for a person).
    // A2A 0.3 reads /.well-known/agent-card.json; agents built before it read agent.json: the same card at both.
    app.get(['/.well-known/agent.json', '/.well-known/agent-card.json'], (req, res) => {
        const layer = require('openvibe-shared/agent-layer');
        const card = require('./connections/a2a').actorCard({ baseUrl: config.baseUrl, version: VERSION });
        const manifest = layer.agentManifest(require('./agent-descriptor'));
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');
        res.end(JSON.stringify({ ...manifest, ...card, skills: card.skills, a2a: { url: card.url, capabilities: card.capabilities } }));
    });
    const agentLayer = express();
    require('openvibe-shared/agent-layer').mount(agentLayer, {
        descriptor: require('./agent-descriptor'),
        render: require('./agent-layer-pages').createAgentLayerPages(ctx, pageRoutes.publicViews).renderPublicPage,
    });
    app.use((req, res, next) => {
        const twin = req.path.endsWith('.md') || req.query.format === 'markdown' || String(req.headers.accept || '').includes('text/markdown');
        if (req.path !== '/.well-known/agent.json' && !twin) return next();
        return agentLayer(req, res, next);
    });
    app.use(require('./day/page').router(ctx));
    app.use(pageRoutes);
    // Anything else (12-09, the error-page walk): the network's not-found card with the ways on.
    app.use((req, res) => send(res, 404, { viewer: req.viewer, config, path: req.originalUrl, title: 'Page not found', styles: ['kit.css'],
        body: require('openvibe-sdk/html').raw(require('openvibe-shared/kit').gone({ title: 'Page not found', text: 'There is nothing at this address. It may have moved, or the link has a typo.',
            actions: [{ href: '/', label: 'Give Actor a task' }, { href: '/agents', label: 'The agents' }, { href: '/docs', label: 'The API' }] })) }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        // Never log request bodies: tasks are people's own words.
        log.error('[Actor]', err && err.message ? err.message.slice(0, 300) : err);
        if (res.headersSent) return;
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (err && err.type === 'entity.parse.failed') return contracts.http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return req.path.startsWith('/api/') ? contracts.http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov }) : res.status(413).type('text/plain').send('That task was too long.');
        if (req.path.startsWith('/api/')) return contracts.http.sendProblem(res, 500, 'internal.error', { detail: 'Internal error', ctx: req.ov });
        res.status(500).type('text/plain').send('Something went wrong on our side. Try again in a moment.');
    });

    return { app, ctx };
}

module.exports = { createApp };
