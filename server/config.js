'use strict';

/**
 * OpenVibe.Actor configuration. Every value comes from the environment (production: /etc/openvibe/actor.env, see
 * .env.example). Only environment variable NAMES appear in code and docs; secrets are never logged.
 *
 * load(env) is pure so tests can build a config without touching process.env.
 */
require('dotenv').config();
const trim = (s) => String(s || '').replace(/\/+$/, '');
const int = (v, def) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : def);
const num = (v, def) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : def);
// An optional price: undefined when nobody typed one, so the provider's published card is used.
const optNum = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);
const bool = (v) => /^(1|true|on|yes)$/i.test(String(v == null ? '' : v).trim());
// A JSON list from the environment (the connector servers OpenVibe offers); a broken value is no list, never a crash.
const jsonList = (v) => { if (!v) return []; try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } };

function load(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    // A self-hosted Actor (docs/self-host.md): one owner signs in with a password, no OpenVibe.Network, PGlite unless
    // DATABASE_URL is set; the integrations that need a Network service identity (Bot, Codes, Chat, Events) are off.
    const selfHosted = env.ACTOR_SELF_HOSTED === '1';
    const port = int(env.PORT, 4950);
    const baseUrl = trim(env.BASE_URL || (isProduction ? 'https://openvibe.actor' : `http://localhost:${port}`));
    const networkUrl = trim(env.OV_NETWORK_URL || 'https://openvibe.network');
    // The fabric reply word cap: a strict positive integer from the environment, else the documented default
    // (500) — an invalid setting (0, negative, fractional, junk) never silently becomes a 1-word cap.
    const rawReplyCap = String(env.ACTOR_FABRIC_REPLY_MAX_WORDS ?? '').trim();
    const parsedReplyCap = /^\d+$/.test(rawReplyCap) ? Number(rawReplyCap) : NaN;
    const fabricReplyMaxWords = Number.isSafeInteger(parsedReplyCap) && parsedReplyCap > 0 ? parsedReplyCap : 500;

    return {
        service: 'actor',
        agentUi: bool(env.ACTOR_AGENT_UI),
        codesSessionBridge: env.ACTOR_CODES_SESSION_BRIDGE == null ? !selfHosted : bool(env.ACTOR_CODES_SESSION_BRIDGE),
        // Hosted direct coding tasks use the shared runtime; the self-hosted build has no Codes service.
        unifiedCodeRuns: env.ACTOR_UNIFIED_CODE_RUNS == null ? !selfHosted : bool(env.ACTOR_UNIFIED_CODE_RUNS),
        // What an agent turn on the free AI takes, about (11-17: 11,134 and 10,986 tokens): less left and it never starts there.
        freeTurnTokens: Math.max(1000, Number(env.ACTOR_FREE_TURN_TOKENS) || 12000),
        // A guided hand-off (plan item 24): hand_to_person may name the one field the person should use, outlined on the
        // agent's browser by Link's guide. Off until the Link release with guide is on the person's machines.
        guidedHandoff: bool(env.ACTOR_GUIDED_HANDOFF),
        a4ModelSwitch: env.ACTOR_A4_MODEL_SWITCH == null ? !selfHosted : bool(env.ACTOR_A4_MODEL_SWITCH),
        // Hand-off notes (plan 249): when the person's own computer takes a task whose run stopped on the spent free AI, it
        // gets the run's plan, next step and checked public results, and is told which of the task's approvals still wait
        // for the person (ids and links only). Off unless ACTOR_HANDOFF_NOTES=1.
        handoffNotes: bool(env.ACTOR_HANDOFF_NOTES),
        // Message discipline (plan W10): the hard word cap on outgoing fabric replies. Loaded from the
        // environment like every other knob here; the adapters read config.fabric.replyMaxWords.
        fabric: { enabled: bool(env.ACTOR_WORK_FABRIC), replyMaxWords: fabricReplyMaxWords },
        // Take this page (plan 129): the person moves the page on the agent's desk into their own browser. Off by default.
        desks: { handTab: bool(env.ACTOR_DESK_HAND_TAB) },
        port,
        host: env.HOST || '127.0.0.1',
        nodeEnv,
        isProduction,
        baseUrl,
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 2,
        // Per-caller limits (server/http/caller-limits.js, roadmap WS-R task 4): the reads one caller (an app, a
        // person, else an address) may make per minute and per hour. Creating a task has its own, tighter numbers.
        limits: {
            minute: Math.max(1, int(env.ACTOR_LIMITS_MINUTE, 120)),
            hour: Math.max(1, int(env.ACTOR_LIMITS_HOUR, 3000)),
        },

        // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner role). In
        // development without DATABASE_URL an embedded PGlite database in data/pglite is used (ACTOR_PGLITE_DIR
        // overrides the directory).
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '', pgliteDir: env.ACTOR_PGLITE_DIR || (selfHosted && env.DATA_DIR ? `${env.DATA_DIR.replace(/\/+$/, '')}/pglite` : '') },
        selfHosted: {
            on: selfHosted,
            ownerName: String(env.ACTOR_OWNER_NAME || 'owner').slice(0, 64),
            ownerSubject: env.ACTOR_OWNER_SUBJECT || '',
            passwordHash: env.ACTOR_OWNER_PASSWORD_HASH || '',
            ownerToken: env.ACTOR_OWNER_TOKEN || '',
            sessionSecret: env.ACTOR_SESSION_SECRET || '',
        },
        valkey: { url: env.VALKEY_URL || '', prefix: env.VALKEY_PREFIX || 'ov:actor:' },
        // The people who may change this site's own settings (the connectors page and the admin API). OpenVibe's
        // owner account says so itself (is_owner on its session); these are the rest: a self-hosted Actor's one
        // owner, or a site whose owner is named here. A usr_… subject id, never a name.
        owner: {
            subjects: [...new Set([
                ...String(env.ACTOR_OWNER_SUBJECTS || '').split(',').map((x) => x.trim()).filter(Boolean),
                ...(selfHosted && env.ACTOR_OWNER_SUBJECT ? [String(env.ACTOR_OWNER_SUBJECT).trim()] : []),
            ])],
        },

        // computer_copy_file (plan 129): an agent copies one file from one of the person's computers to another. Off
        // unless ACTOR_COMPUTER_FILE_COPY=1.
        computerFileCopy: env.ACTOR_COMPUTER_FILE_COPY === '1',

        // A drill (ACTOR_DRILL=1) keeps every background loop off, the network's convention: the wait deadlines
        // and the sweep do not run in a drill.
        drill: env.ACTOR_DRILL === '1' || env.ACTOR_DRILL === 'true',
        // Waits (plan A2): how many a person may hold open, how many one task may hold, how long a deadline may
        // be, how big a matcher may be. The hard caps live in the code (server/waits/limits.js).
        waits: {
            perPerson: int(env.ACTOR_WAIT_PER_PERSON, 5),
            perTask: int(env.ACTOR_WAIT_PER_TASK, 1),
            perTaskLifetime: int(env.ACTOR_WAIT_PER_TASK_LIFETIME, 5),
            deadlineMs: int(env.ACTOR_WAIT_DEADLINE_MS, 6 * 60 * 60_000),
            filterClauses: int(env.ACTOR_WAIT_FILTER_CLAUSES, 4),
            // Plan 377: time waits end through openvibe-sdk/events createPgWaits (server/waits/sdk.js). Off by default.
            sdk: env.ACTOR_WAITS_SDK === '1',
        },

        // OpenVibe.Network: SSO (OAuth2 authorization server with PKCE) and its JWKS.
        networkUrl,
        networkInternalUrl: trim(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
        // OpenVibe.Report's internal base (server/report.js): loopback in production, where Report runs beside Actor.
        reportInternalUrl: trim(env.OV_REPORT_INTERNAL_URL || 'http://127.0.0.1:5080'),
        // Session reports for ended tasks (server/report.js), off by default: turn on only once Report answers
        // POST /internal/session-reports/withdraw, or a copy left by a lost answer could not be taken back.
        sessionReports: env.ACTOR_SESSION_REPORTS === '1' || env.ACTOR_SESSION_REPORTS === 'true',
        networkIssuer: trim(env.OV_NETWORK_ISSUER || networkUrl),
        // The audience app, agent and service tokens for Actor's API carry (actor.task.* capabilities).
        audience: env.ACTOR_AUDIENCE || 'openvibe.actor',
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'actor',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            redirectUri: env.OV_OAUTH_REDIRECT_URI || `${baseUrl}/auth/callback`,
            scope: 'profile',
            sessionAudience: env.OV_SESSION_AUDIENCE || 'openvibe.network',
        },
        cookies: { secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProduction },
        // openvibe.expert (plan §D item 6, 11-28): the Experts gallery on its own domain, from this process, with its
        // own sign-in client (Network's `expert`). Off until its secret is set: then this host answers it.
        expert: {
            baseUrl: trim(env.EXPERT_BASE_URL || 'https://openvibe.expert'),
            clientId: env.EXPERT_OAUTH_CLIENT_ID || 'expert',
            clientSecret: env.EXPERT_OAUTH_CLIENT_SECRET || '',
            // Plan 254: each gallery card (the /experts page and GET /api/v1/gallery) carries the measured grade of the
            // version it names. Off unless ACTOR_EXPERT_GRADES=1: then no card has a grade and no grade is read.
            grades: env.ACTOR_EXPERT_GRADES === '1',
            // An Expert's page shows `openvibe-agent run bp_…@N` for the version on it (plan 254). Off until the SDK
            // that runs a version by its address is released and pinned here: until then the command would fail.
            runCommand: env.ACTOR_EXPERT_RUN_COMMAND === '1',
        },

        // OpenVibe.AI (plan L55 C3): the model gateway a person's own keys live in, and — with the router on — the
        // model layer of this product. Actor then holds NO provider key at all: every model call is a run of
        // ai.complete on AI, which picks the offer (price, latency, policy) for each tier and says which model ran.
        // The token is Actor's service token for audience openvibe.ai (the grant: ai.run.create, namespace ai.complete).
        ai: {
            url: trim(env.OV_AI_URL || (nodeEnv === 'test' ? 'http://127.0.0.1:9' : 'https://ai.openvibe.services')),   // tests never reach production (11-28)
            audience: 'openvibe.ai',
            scope: 'ai.run.create',
            clientId: env.OV_OAUTH_CLIENT_ID || 'actor',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            timeoutMs: Math.max(5000, int(env.ACTOR_AI_TIMEOUT_MS, 180_000)),
            waitMs: Math.max(1000, int(env.ACTOR_AI_WAIT_MS, 120_000)),
            // The AI layer of every product: with this on, the tiers below run on AI's router and the operator's
            // provider keys (ACTOR_DEEPSEEK_API_KEY, ACTOR_OPENAI_API_KEY, …) are not used. Hosted
            // Actor uses this by default; self-hosted Actor keeps its own model choices.
            router: env.ACTOR_AI_ROUTER == null ? isProduction && !selfHosted : bool(env.ACTOR_AI_ROUTER),
            // Hosted chat completions use Exchange's compatible API. Slow classes and targeted runs
            // keep the runs API, which carries their extra controls. Set 0 to use the runs API for all.
            exchangeRouter: env.ACTOR_EXCHANGE_ROUTER == null ? isProduction && !selfHosted : bool(env.ACTOR_EXCHANGE_ROUTER),
            exchangeUrl: trim(env.ACTOR_EXCHANGE_URL || (nodeEnv === 'test' ? 'http://127.0.0.1:9' : 'https://api.openvibe.exchange')),
            // Each tier's policy on the router: floor and ceiling in one name (economy = cheapest healthy, fast =
            // quickest, balanced = price and latency, auto = the router's own, private = OpenVibe-run/local only).
            // An exact id (<org>/<model>@<revision>) pins a model when AI's catalog is on.
            models: {
                fast: env.ACTOR_AI_MODEL_FAST || 'openvibe/economy',
                smart: env.ACTOR_AI_MODEL_SMART || 'openvibe/balanced',
                best: env.ACTOR_AI_MODEL_BEST || 'openvibe/auto',
                check: env.ACTOR_AI_MODEL_CHECK || 'openvibe/economy',
                vision: env.ACTOR_AI_MODEL_VISION || 'openvibe/auto',
                // The open model ("Private", 11-29): AI's private policy answers on OpenVibe-run capacity only (the
                // shared node's own models through Link), never an outside provider.
                private: env.ACTOR_AI_MODEL_PRIVATE || 'openvibe/private',
            },
            // The per-call liability ceiling (USD, exact decimal) AI holds against the person's Balance. Unset: no cap.
            maxCostUsd: optNum(env.ACTOR_AI_MAX_COST_USD),
            // Latency classes (plan BA/HO): a routine's or a goal's run may wait, so it asks AI's router for the
            // "background" class (a Flex tier, off-peak, or the host's own idle model). Contracts 0.336.0 carries
            // options.latency (BA3); off until AI is deployed with it, because an older AI refuses an unknown option.
            latencyClasses: bool(env.ACTOR_AI_LATENCY_CLASSES),
            // The AI Exchange catalog (PLAN G-P9), off by default: GET /v1/models from OpenVibe.AI, cached, to offer
            // its aliases and exact ids where a person picks the model their tasks run on. Off, the model field is
            // the plain one it was before.
            catalog: env.ACTOR_AI_CATALOG === '1' || env.ACTOR_AI_CATALOG === 'true',
            // An Expert's price a run (plan 254, server/agents/expert-price.js), off by default: Exchange's catalog read at
            // exchangeUrl with this service's token, priced by openvibe-sdk/agents/blueprint's estimate(). Off: no price shown.
            expertPrices: bool(env.ACTOR_EXPERT_PRICES),
            // With it, signed in, also on the person's own keys and computers: OpenVibe.AI's GET /api/v1/choices read at
            // url with the person's own session token. Off by default: Exchange's price alone.
            expertOwnPrices: bool(env.ACTOR_EXPERT_OWN_PRICES),
        },
        // The model providers behind the agent systems (server/agents/catalog.js). A provider without its key is
        // listed as unavailable, with the reason; nothing is invented. Keys are the operator's.
        providers: {
            deepseek: { apiKey: env.ACTOR_DEEPSEEK_API_KEY || '', baseUrl: trim(env.ACTOR_DEEPSEEK_BASE_URL || 'https://api.deepseek.com'), model: env.ACTOR_DEEPSEEK_MODEL || 'deepseek-flash', inputUsdPerMtok: optNum(env.ACTOR_DEEPSEEK_INPUT_USD_PER_MTOK), outputUsdPerMtok: optNum(env.ACTOR_DEEPSEEK_OUTPUT_USD_PER_MTOK) },
            openai: { apiKey: env.ACTOR_OPENAI_API_KEY || '', baseUrl: trim(env.ACTOR_OPENAI_BASE_URL || 'https://api.openai.com/v1'), model: env.ACTOR_OPENAI_MODEL || 'gpt-5-mini', checkModel: env.ACTOR_OPENAI_CHECK_MODEL || 'gpt-5-nano', groundedCheckModel: env.ACTOR_OPENAI_GROUNDED_CHECK_MODEL || 'gpt-5-mini', visionModel: env.ACTOR_OPENAI_VISION_MODEL || '', inputUsdPerMtok: optNum(env.ACTOR_OPENAI_INPUT_USD_PER_MTOK), outputUsdPerMtok: optNum(env.ACTOR_OPENAI_OUTPUT_USD_PER_MTOK) },
            local: { url: trim(env.ACTOR_LOCAL_LLM_URL || ''), model: env.ACTOR_LOCAL_LLM_MODEL || '' },
            // The runtime's model on any OpenAI-compatible endpoint (Ollama, llama.cpp, vLLM, another provider) instead
            // of DeepSeek: a self-hosted Actor's usual choice. Priced per million tokens at what the operator says
            // (0 for a model on their own hardware); it also checks its own answers when no other family is configured.
            runtime: {
                url: trim(env.ACTOR_RUNTIME_URL || ''), model: env.ACTOR_RUNTIME_MODEL || '', apiKey: env.ACTOR_RUNTIME_API_KEY || '',
                inputUsdPerMtok: Math.max(0, num(env.ACTOR_RUNTIME_INPUT_USD_PER_MTOK, 0)), outputUsdPerMtok: Math.max(0, num(env.ACTOR_RUNTIME_OUTPUT_USD_PER_MTOK, 0)),
            },
            // Any other OpenAI-compatible endpoint (Actor v2, models.js): tiers may name `compatible:<model>`. Empty
            // turns it off. Priced at what the operator says.
            compatible: {
                baseUrl: trim(env.ACTOR_COMPAT_URL || ''), apiKey: env.ACTOR_COMPAT_API_KEY || '', model: env.ACTOR_COMPAT_MODEL || '',
                inputUsdPerMtok: Math.max(0, num(env.ACTOR_COMPAT_INPUT_USD_PER_MTOK, 0)), outputUsdPerMtok: Math.max(0, num(env.ACTOR_COMPAT_OUTPUT_USD_PER_MTOK, 0)),
            },
        },
        // The one agent loop's model tiers (server/runtime/models.js). A tier may be pinned as `provider:model`
        // (provider one of openai, deepseek, runtime, compatible, local). Absent, the tier takes the strongest model
        // each configured key offers, in providerOrder, from the provider's own model list at boot.
        models: {
            tiers: {
                fast: env.ACTOR_MODEL_FAST || '',
                smart: env.ACTOR_MODEL_SMART || '',
                best: env.ACTOR_MODEL_BEST || '',
                check: env.ACTOR_MODEL_CHECK || '',
                vision: env.ACTOR_MODEL_VISION || '',
            },
            providerOrder: String(env.ACTOR_MODEL_PROVIDER_ORDER || 'openai,deepseek,runtime,compatible,local').split(',').map((x) => x.trim()).filter(Boolean),
            listTimeoutMs: Math.max(500, int(env.ACTOR_MODEL_LIST_TIMEOUT_MS, 5000)),
        },
        // The OpenVibe services the runtime acts through.
        services: {
            searchUrl: trim(env.ACTOR_SEARCH_URL || 'https://search.openvibe.network'),
            // OpenVibe.Exchange's public model list, for the Agents page's "any model" (empty: the page links to Exchange only).
            exchangeModelsUrl: env.ACTOR_EXCHANGE_MODELS_URL != null ? trim(env.ACTOR_EXCHANGE_MODELS_URL) : (env.NODE_ENV === 'test' ? '' : 'https://openvibe.exchange/api/v1/models'),
            toolsUrl: trim(env.ACTOR_TOOLS_URL || 'https://openvibe.tools'),
            // OpenVibe.Bot: the person's own robots (list_my_robots, robot_steps). Empty turns the robot tools off.
            botUrl: trim(env.ACTOR_BOT_URL != null ? env.ACTOR_BOT_URL : (selfHosted ? '' : 'http://127.0.0.1:4630')),
            botPublicUrl: trim(env.ACTOR_BOT_PUBLIC_URL || 'https://openvibe.bot'),
            // OpenVibe.Vision's review panel judges a page Link drew for the Design bot (plan §AD.25). Empty turns it off
            // (a picture is then read by the vision model alone); the panel's models are comma separated (none: AI picks).
            visionUrl: trim(env.ACTOR_VISION_URL != null ? env.ACTOR_VISION_URL : (selfHosted ? '' : 'http://127.0.0.1:5130')),
            visionReviewModels: String(env.ACTOR_VISION_REVIEW_MODELS || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 3),
            // OpenVibe.Codes: the `codes` agent runs a person's coding task on their own machine. Empty turns it off.
            codesUrl: trim(env.ACTOR_CODES_URL != null ? env.ACTOR_CODES_URL : (selfHosted ? '' : 'http://127.0.0.1:4900')),
            codesPublicUrl: trim(env.ACTOR_CODES_PUBLIC_URL || 'https://openvibe.codes'),
            // OpenVibe.Run: a browser session on a desk host when none of the person's own machines has a desk for the
            // task (Desks plan D6). It is also where a skill's code runs (ADR-060). Empty turns it off.
            runUrl: trim(env.ACTOR_RUN_URL != null ? env.ACTOR_RUN_URL : (selfHosted ? '' : 'http://127.0.0.1:4920')),
            // OpenVibe.Live: an agent desk's private stream and its embed (Agent Streams S1). Empty turns the live
            // tile off (the still fallback stays). The person's own token mints the view ticket; Actor never stores it.
            liveUrl: trim(env.ACTOR_LIVE_URL != null ? env.ACTOR_LIVE_URL : 'https://openvibe.live'),
            livePublicUrl: trim(env.ACTOR_LIVE_PUBLIC_URL != null ? env.ACTOR_LIVE_PUBLIC_URL : 'https://openvibe.live'),
            // OpenVibe.Media: where a sandbox skill's code bytes are stored, private to Actor's tenant (ADR-060).
            // Empty means a sandbox skill cannot be published (a prompt skill is unaffected).
            mediaUrl: trim(env.ACTOR_MEDIA_URL != null ? env.ACTOR_MEDIA_URL : (selfHosted ? '' : 'http://127.0.0.1:4100')),
            // Where "Run it on my machine" goes: Link's setup, which turns the skill runner on a person's Link machine.
            linkUrl: trim(env.ACTOR_LINK_URL || 'https://openvibe.link'),
            // Where a person's Link machines and desks live (the panel's /machines pages).
            linkPublicUrl: trim(env.ACTOR_LINK_PUBLIC_URL || 'https://openvibe.link'),
            // OpenVibe.Space: the person's own spaces, which their agent builds (plan 2026-10-22 §Z stage Z1).
            // Empty turns the space tools off.
            spaceUrl: trim(env.ACTOR_SPACE_URL != null ? env.ACTOR_SPACE_URL : (selfHosted ? '' : 'http://127.0.0.1:4940')),
            // OpenVibe.Git (git.openvibe.codes): the person's own repositories, which their agent makes, writes and opens
            // changes on (plan §AD.10 step 1). Empty turns the git tools off.
            gitUrl: trim(env.ACTOR_GIT_URL != null ? env.ACTOR_GIT_URL : (selfHosted ? '' : 'http://127.0.0.1:5270')),
            // OpenVibe.Watch: where a trigger's subscription lives (plan §12 A-4). The person's own token is
            // always the authority; empty turns triggers off.
            watchUrl: trim(env.ACTOR_WATCH_URL != null ? env.ACTOR_WATCH_URL : (selfHosted ? '' : 'http://127.0.0.1:4730')),
            // OpenVibe.Tips: where a tip is paid (its checkout makes the Billing transfer) and where a creator's
            // page is looked up to resolve the person who receives it (plan HO7). The person's own token pays, at
            // their own approval; empty turns the spending tool off.
            tipsUrl: trim(env.ACTOR_TIPS_URL != null ? env.ACTOR_TIPS_URL : (selfHosted ? '' : 'http://127.0.0.1:4610')),
            // OpenVibe.Email (track HO6): an agent answers the mail sent to its own address. Actor reads one letter in
            // full text and sends the reply from the agent's inbox, over loopback under its own service token. Empty
            // turns the mail consumer off.
            mailUrl: trim(env.ACTOR_MAIL_URL != null ? env.ACTOR_MAIL_URL : (selfHosted ? '' : 'http://127.0.0.1:5250')),
            // Where a person opens their mailbox: the draft card points here, and the person sends it themselves.
            mailPublicUrl: trim(env.ACTOR_MAIL_PUBLIC_URL || 'https://openvibe.email'),
            // OpenVibe.Download: the person's own drive (the files_* tools). The person's own token is the
            // credential; a sync key is never used here. Empty turns the file tools off.
            downloadUrl: trim(env.ACTOR_DOWNLOAD_URL != null ? env.ACTOR_DOWNLOAD_URL : (selfHosted ? '' : 'https://openvibe.download')),
            // The same drive as the person opens it (the link a file answer carries).
            downloadPublicUrl: trim(env.ACTOR_DOWNLOAD_PUBLIC_URL || 'https://openvibe.download'),
            // OpenVibe Git (git.openvibe.codes): where the shared-node check asks whether the person may read a
            // repository, with the person's own token.
            gitUrl: trim(env.ACTOR_GIT_URL || 'https://git.openvibe.codes'),
        },

        // Skills that run code in a sandbox (plan HO8, ADR-060). A tool's code is stored in Media under Actor's
        // tenant; a run is one OpenVibe.Run function job (openvibe-skill-runner@1.0.0) with a 120 s lifetime. The
        // placement wait is how long the step waits for a Link before it says, plainly, that none offered to run it.
        skills: {
            mediaTenant: trim(env.ACTOR_MEDIA_TENANT || env.OV_OAUTH_CLIENT_ID || 'actor'),
            placementWaitMs: Math.max(1000, int(env.ACTOR_SKILL_PLACEMENT_WAIT_MS, 12000)),
            ttlMs: 120000,
        },

        // Artifacts (Actor v2, stage V2-4): what one task may make. The bytes live in Actor's own PostgreSQL,
        // private to the task's owner (server/runtime/artifacts.js says why not Media yet). 256 KB a file, 2 MB a task.
        artifacts: {
            maxFileBytes: Math.max(1024, int(env.ACTOR_ARTIFACT_MAX_FILE_BYTES, 256 * 1024)),
            maxTaskBytes: Math.max(1024, int(env.ACTOR_ARTIFACT_MAX_TASK_BYTES, 2 * 1024 * 1024)),
        },

        // Durable runs (Actor v2, stage V2-9): a checkpoint after every step, sealed with AES-256-GCM under
        // ACTOR_CHECKPOINT_KEY (64 hex characters). Without a valid key, checkpoints are off and a task behaves as
        // before (a restart marks it interrupted). The last `keep` checkpoints per task are kept; a task is resumed at
        // most `maxResumes` times, then the next interruption fails it.
        checkpoints: {
            key: String(env.ACTOR_CHECKPOINT_KEY || ''),
            keep: Math.max(1, int(env.ACTOR_CHECKPOINT_KEEP, 50)),
            maxResumes: Math.max(0, int(env.ACTOR_CHECKPOINT_MAX_RESUMES, 2)),
        },
        // Pick up a desk run (plan 129): a paused or interrupted desk run's task page offers Resume and Fork with a
        // placement picker. Off unless ACTOR_DESK_PICKUP is on; it needs checkpoints too.
        deskPickup: bool(env.ACTOR_DESK_PICKUP),

        // The connections a person added (Actor v2, stage V2-11): MCP servers and A2A agents. The token of a
        // connection is sealed under ACTOR_CONNECTOR_KEY (64 hex characters); without a key no token is stored.
        // ACTOR_CONNECTOR_SERVERS is a JSON list of the servers OpenVibe offers ready to turn on (Know's ov-know is
        // one of them).
        connectors: {
            key: String(env.ACTOR_CONNECTOR_KEY || ''),
            builtins: jsonList(env.ACTOR_CONNECTOR_SERVERS),
            // A read-only look at an existing session of a connected A2A agent (plan 252,
            // server/connections/session-view.js). Off unless ACTOR_HARNESS_SESSION_VIEW=1.
            sessionView: bool(env.ACTOR_HARNESS_SESSION_VIEW),
        },

        // What one person may spend without paying (plan T17: "free tier from the bounded allowance"), and the
        // operator's ceiling over everyone in one UTC day. A request above the person's tier is refused, never lowered.
        allowance: {
            tasksPerDay: Math.max(0, int(env.ACTOR_FREE_TASKS_PER_DAY, 20)),
            perTaskUsd: num(env.ACTOR_FREE_PER_TASK_USD, 0.05),
            perDayUsd: num(env.ACTOR_FREE_PER_DAY_USD, 0.05),
        },
        spendCapUsdPerDay: num(env.ACTOR_MAX_COST_USD_PER_DAY, 2),
        agents: {
            maxPerOwner: Math.max(1, int(env.ACTOR_AGENTS_MAX_PER_OWNER, 10)),
            tickMax: Math.max(1, int(env.ACTOR_AGENTS_TICK_MAX, 5)),
        },
        // Tasks running at once in this process; more wait queued.
        maxRunning: Math.max(1, int(env.ACTOR_MAX_RUNNING, 4)),
        // A task's own clock (Actor v2): the row keeps its timeout_ms at creation. The default is 10 minutes; a "best"
        // task may run up to an hour. Older rows (and a task without the column) use taskTimeoutMs.
        taskTimeoutMs: Math.max(10_000, int(env.ACTOR_TASK_TIMEOUT_MS, 600_000)),
        bestTimeoutMs: Math.max(10_000, int(env.ACTOR_BEST_TASK_TIMEOUT_MS, 3_600_000)),
        // The one agent loop (server/runtime/loop.js). No turn cap: it stops on the budget, the task's clock, a loop
        // (the same tool and input three times) or its answer. Reflections before answering are the writer's own;
        // `checkReflections` caps the verifier's second-family passes (the DeepSeek research: two at most).
        loop: {
            maxToolCallsPerTurn: Math.max(1, int(env.ACTOR_LOOP_MAX_TOOL_CALLS, 12)),
            selfReflections: Math.max(0, int(env.ACTOR_LOOP_SELF_REFLECTIONS, 1)),
            checkReflections: Math.min(2, Math.max(0, int(env.ACTOR_LOOP_CHECK_REFLECTIONS, 2))),
            toolResultChars: Math.max(500, int(env.ACTOR_LOOP_TOOL_RESULT_CHARS, 6000)),
            // Context editing (server/runtime/context-edit.js): past this many characters of conversation, tool results
            // older than the most recent ACTOR_LOOP_CONTEXT_KEEP are sent cut to an excerpt (0 turns it off).
            contextTriggerChars: Math.max(0, int(env.ACTOR_LOOP_CONTEXT_TRIGGER_CHARS, 60000)),
            contextKeepTools: Math.max(1, int(env.ACTOR_LOOP_CONTEXT_KEEP, 8)),
            // Sub-agents (stage V2-7), "best" mode only: a self-contained sub-goal runs as a child loop with a share
            // of what is left of the budget and a cap on its model calls. At most 4 at once, depth 1.
            subAgents: env.ACTOR_LOOP_SUB_AGENTS !== '0',
            subAgentShare: Math.min(0.5, Math.max(0.05, Number(env.ACTOR_LOOP_SUB_AGENT_SHARE) || 0.25)),
            subAgentCalls: Math.max(1, int(env.ACTOR_LOOP_SUB_AGENT_CALLS, 8)),
            // computer_batch (plan 255): a few computer steps in one turn, each through the gate and its checkpoint.
            // Off unless ACTOR_COMPUTER_BATCH=1.
            computerBatch: env.ACTOR_COMPUTER_BATCH === '1',
            // Plan 255 (off by default): the computer_* tools go to the model as one short line each, and tool_details
            // loads one tool's input, permission rules and what is kept when it is about to be used.
            compactDeskTools: env.ACTOR_DESK_TOOLS_COMPACT === '1',
        },
        // Task webhooks (server/tasks/webhooks.js): how often due deliveries are sent, and how long one may take.
        webhooks: {
            intervalMs: Math.max(1000, int(env.ACTOR_WEBHOOK_INTERVAL_MS, 5000)),
            timeoutMs: Math.max(1000, int(env.ACTOR_WEBHOOK_TIMEOUT_MS, 10_000)),
        },

        // Ask Actor from chat (server/chat/asks.js): "@actor …" in OpenVibe's global chat or the person's own channel,
        // taken from chat.message.created and answered in the same room through Chat's service API (url, loopback in
        // production). ACTOR_CHAT_ASKS=0 turns it off; the limits are per person and across everyone, per hour.
        chat: {
            asks: env.ACTOR_CHAT_ASKS !== '0' && !selfHosted,
            url: trim(env.ACTOR_CHAT_URL != null ? env.ACTOR_CHAT_URL : 'http://127.0.0.1:4400'),
            perHour: Math.max(1, int(env.ACTOR_CHAT_ASKS_PER_HOUR, 5)),
            allPerHour: Math.max(1, int(env.ACTOR_CHAT_ASKS_ALL_PER_HOUR, 60)),
            replyIntervalMs: Math.max(200, int(env.ACTOR_CHAT_REPLY_INTERVAL_MS, 2000)),
        },

        // OpenVibe.Space, where the person answers the approval to publish a space their agent built (the Dock's
        // approvals proxy asks the mode that owns the approval; agents/timeline.js productUrl). ACTOR_SPACE_URL
        // points at it; without it the space tools are off.
        space: {
            url: trim(env.ACTOR_SPACE_URL != null ? env.ACTOR_SPACE_URL : (selfHosted ? '' : 'http://127.0.0.1:4940')),
        },

        // An agent answers the mail sent to its own address (track HO6). `enabled` gates the consumer itself;
        // `addresses` is what Mail hands out, so a reply to one of the owner's OWN addresses is sent directly (it
        // never leaves the host) while a reply to anyone else is the person's approval. Keep these in step with
        // Mail's MAIL_BASE_DOMAIN, MAIL_MASK_DOMAIN and BURNER_DOMAINS.
        mail: {
            answers: env.ACTOR_MAIL_ANSWERS !== '0' && !selfHosted,
            addresses: {
                base: env.ACTOR_MAIL_BASE_DOMAIN || 'openvibe.email',
                mask: env.ACTOR_MAIL_MASK_DOMAIN || 'mask.openvibe.email',
                burners: String(env.ACTOR_MAIL_BURNER_DOMAINS || 'burn1.openvibe.email,burn2.openvibe.email,burn3.openvibe.email')
                    .split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
            },
        },

        // OpenVibe.Events → this service (server/events-consumer.js). The secret signs a delivery (comma-separated
        // for rotation, 32+ characters each); unset turns POST /internal/events off (503). The url is where the
        // network.account.export_requested and network.account.deleted subscriptions are created at boot, off when
        // unset. Both topics are ADR-033: account export and deletion (server/identity/account-data.js).
        events: {
            secrets: String(env.ACTOR_EVENTS_SECRET || '').split(',').map((x) => x.trim()).filter(Boolean),
            url: trim(env.ACTOR_EVENTS_URL || env.EVENTS_URL || ''),
            endpoint: env.ACTOR_EVENTS_ENDPOINT || '',
        },
    };
}

module.exports = { load };
