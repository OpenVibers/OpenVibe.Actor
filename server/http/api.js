'use strict';

/**
 * /api/v1 — Actor's API (capabilities in openvibe-contracts manifests/capabilities/actor.*):
 *
 *   GET  /agents                 actor.agent.read (public)   no person: the agent systems, their rate cards and availability;
 *                                                           a signed-in person: their own contacts (actor.agent-list@1)
 *   GET  /agent-systems          actor.agent.read (public)   the agent systems even for a signed-in caller
 *   GET  /agents/presets         actor.agent.read (public)   the four presets a contact can copy
 *   POST /agents                 actor.agent.manage           create one of your contacts (optionally from a preset)
 *   GET  /agents/:id             actor.agent.manage           one contact (another person's is 404)
 *   PATCH/DELETE /agents/:id     actor.agent.manage           change it, or delete it (Vibe is 409 actor.agent.vibe)
 *   PUT  /agents/:id/level       actor.agent.manage           actor.level-change@1: set the approval level
 *   POST /route                  actor.agent.read (public)   which agent a task would go to, and why (nothing runs)
 *   POST /tasks                  actor.task.create           give Actor a task (actor.task-create-request@1 → platform.task@1;
 *                                                           with webhooks, the answer carries webhook_secret once)
 *   GET  /tasks                  actor.task.list             your tasks, newest first
 *   GET  /tasks/:id              actor.task.read             one task
 *   GET  /tasks/:id/events       actor.task.read             its live stream (actor.task-event@2, Last-Event-ID)
 *   GET  /tasks/:id/artifacts/:mediaId actor.task.read       one file or chart the task made, from Actor's own database
 *   POST /tasks/:id/cancel       actor.task.create           stop it
 *   GET  /assignments/:id        actor.assignment.read       one node of the delegated-work tree and its children
 *   POST /assignments/:id/cancel actor.assignment.cancel     cancel that node and every node below it
 *
 * A task is visible to its requester only (or to tokens of the project it belongs to); anyone else gets 404, the same
 * as a task that does not exist. Creating one goes through tasks/create.js (money limits before any work).
 */
const crypto = require('crypto');
const express = require('express');
const contracts = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { ownNetworkToken } = require('./principal');
const runsApi = require('./runs-api');
const store = require('../tasks/store');
const again = require('../tasks/again');
const atif = require('../agents/atif');
const tickets = require('../task-view/tickets');
const catalog = require('../agents/catalog');
const { heuristic } = require('../agents/classify');
const { route, MODES } = require('../agents/router');
const { createTask, replayTask } = require('../tasks/create');
const { findArtifact, sendArtifact } = require('../runtime/artifacts');
const trace = require('../runtime/trace');
const personal = require('../agents/personal');
const contacts = require('../agents/contacts');
const blueprints = require('../agents/blueprints');
const expertChecks = require('../agents/expert-checks');
const voice = require('../agents/voice');
const memoryStore = require('../memory');
const approvals = require('../agents/approvals');
const allows = require('../agents/allows');
const kinds = require('../agents/kinds');
const items = require('../actions/items');
const timeline = require('../agents/timeline');
const assignments = require('../agents/assignments');
const modelPrefs = require('../runtime/model-prefs');
const { recoveryUnsure } = require('../runtime/checkpoint-state');
const driving = require('../agents/driving');
const handTab = require('../agents/hand-tab');
const operator = require('openvibe-sdk/operator');
const stills = require('../tasks/stills');
const replay = require('../tasks/replay');
const { actionTrajectory } = require('../tasks/trajectory');
const teach = require('../teach');
const recorder = require('../teach/recorder');
const routines = require('../teach/routines');
const canvases = require('../canvases');
const skills = require('../skills');
const bpKit = require('openvibe-sdk/agents/blueprint');
const { priceWire, pricesOn, samePrice } = require('../agents/expert-price');

const TASK_ID = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
const USER_ID = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createApi(ctx) {
    const { config, s, engine, stream, principal, limits, webhooks, triggers } = ctx;
    const r = asyncRouter();
    const problem = (req, res, status, code, detail, extra) => contracts.http.sendProblem(res, status, code, { detail, ctx: req.ov, extra });
    // The one agent system's run shape (agents.run@1) and the older run card's agent.run@1 share GET /runs/:id:
    // a reader asks for the new shape with this media type (the SDK's runs.get does) or ?shape=agents.run@1, and
    // every existing caller keeps the snapshot it knows.
    const wantsAgentsRun = (req) => String(req.query.shape || req.query.contract || '') === 'agents.run@1'
        || /application\/vnd\.openvibe\.agents\.run\+json/i.test(String(req.get('accept') || ''));
    // A trigger belongs to the person in the request, and its Watch calls use that person's own token: the
    // Bearer the API was called with, or this site's session token. A service acting for a person is not it.
    const watchToken = (req) => {
        // Only a person's own credential: an app or a service acting for them (kind 'app') holds its own token,
        // and Watch must never see that token as the person's.
        if (!req.principal || req.principal.kind !== 'user') return null;
        const h = String(req.headers.authorization || '');
        if (h.startsWith('Bearer ')) return h.slice(7).trim();
        return req.token || (req.viewer && req.viewer.token) || null;
    };
    const triggerFail = (req, res, out) => problem(req, res, (out.error && out.error.status) || 502, (out.error && out.error.code) || 'actor.trigger.failed', (out.error && out.error.detail) || 'The trigger could not be saved.');
    const triggerOwner = (req) => String(req.principal.requester || '').replace(/^user:/, '');
    // The person's own token, for the calls only they may make: Live's view ticket and Bot's own input route.
    const personToken = (req) => {
        if (!req.principal || req.principal.kind !== 'user') return null;
        const h = String(req.headers.authorization || '');
        if (h.startsWith('Bearer ')) return h.slice(7).trim();
        return req.token || (req.viewer && req.viewer.token) || null;
    };

    r.use(express.json({ limit: '64kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    // ── A canvas belongs to the person, and Chat may draw it beside a Vibe chat (plan HO9) ─────
    // Only the two reads are cross-origin, only for openvibe.chat, and only with the person's own Bearer. A cookie
    // (this site's session) is not a credential another site may spend, and every canvas write stays on this site:
    // a cross-origin request that is not that read is refused before a route sees it. Vary: Origin keeps a shared
    // cache from handing one origin's answer to another. No Access-Control-Allow-Credentials is ever sent.
    const CANVAS_ORIGIN = 'https://openvibe.chat';
    const CANVAS_READ = /^\/me\/canvases(?:\/cnv_[0-9A-HJKMNP-TV-Z]{26})?$/;
    const CANVAS_PATH = /^\/me\/canvases(?:\/[^/]+(?:\/events)?)?$/;
    r.use((req, res, next) => {
        const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/^\/api\/v1/, '');
        if (!CANVAS_PATH.test(path)) return next();
        const origin = String(req.get('origin') || '');
        if (!origin) return next();                       // a same-site fetch, or a server-to-server call
        const same = origin === config.baseUrl || origin === `${req.protocol}://${req.get('host')}`;
        if (same) return next();
        res.vary('Origin');
        if (origin !== CANVAS_ORIGIN) return problem(req, res, 403, 'request.cross_site', 'A canvas can be read from openvibe.chat only.');
        const method = String(req.method || '').toUpperCase();
        const read = CANVAS_READ.test(path);
        if (method === 'OPTIONS') {
            if (!read || String(req.get('access-control-request-method') || 'GET').toUpperCase() !== 'GET') return res.status(403).end();
            res.set('Access-Control-Allow-Origin', CANVAS_ORIGIN)
                .set('Access-Control-Allow-Methods', 'GET')
                .set('Access-Control-Allow-Headers', 'Authorization, Accept')
                .set('Access-Control-Max-Age', '600');
            return res.status(204).end();
        }
        if (!read || method !== 'GET') return problem(req, res, 403, 'request.cross_site', 'Only a canvas read may come from openvibe.chat; every canvas change is made on openvibe.actor itself.');
        res.set('Access-Control-Allow-Origin', CANVAS_ORIGIN);
        if (!/^Bearer\s+\S+/i.test(String(req.get('authorization') || ''))) {
            return problem(req, res, 401, 'token.required', 'Send the person\'s own Network token as a Bearer; cookies are not read from another site.');
        }
        return next();
    });
    r.use('/me/actor', require('../day/cors').cors(ctx.config));
    // The menu's agent stack reads the faces from openvibe.network: the same first-party CORS as the Actor strip.
    r.use('/me/agents/faces', require('../day/cors').cors(ctx.config));
    r.use(principal.middleware);
    // GET /runs and /runs/:id/steps: the one agent system's read-only view (agents.run@1, agents.step@1).
    r.use('/runs', runsApi.createRunsRoutes(ctx));
    r.use('/me/actor', require('../day/routes').router(ctx));
    r.use('/chat-apps', require('../chat-apps/routes').router(ctx));

    // An Action Center read is a first-party service acting for one person, named in the query. A person's own token
    // never reaches another person's items through it.
    const isService = (p) => Boolean(p && p.kind === 'app' && p.claims && String(p.claims.sub || '').startsWith('svc:') && p.claims.actor_type === 'service');

    // ── The Action Center (plan 2026-10-28 §3.10) ────────────
    r.get('/actions', principal.requireCapability('actor.actions.read'), limits.reads('actor.actions.read'), async (req, res) => {
        if (!isService(req.principal)) return problem(req, res, 403, 'capability.denied', 'actor.actions.read is for first-party services');
        const subject = String(req.query.subject || '').trim();
        if (!USER_ID.test(subject)) return problem(req, res, 400, 'subject.invalid', 'subject must be a usr_… subject id');
        const requester = `user:${subject}`;
        const cutoff = new Date(s.now() - 30 * 86_400_000).toISOString();
        // Read open first, and what waits on the person before all else: a task asking its one question is stored as
        // needs_you (engine.js), which store.OPEN does not list, and a running task can wait on a "Needs you:" line.
        // Neither may be cut by the 50 behind newer finished or running work (plan 61).
        const LISTED_OPEN = [...store.OPEN, 'needs_you'];
        const rows = await s.db.many(`SELECT t.*, le.at AS last_at, le.body AS last_event,
                (SELECT count(*) FROM task_events e WHERE e.task_id = t.id AND e.body->>'step' = 'tool_call') AS tool_steps
            FROM tasks t
            LEFT JOIN LATERAL (SELECT body, body->>'at' AS at FROM task_events e WHERE e.task_id = t.id ORDER BY e.seq DESC LIMIT 1) le ON true
            WHERE t.requester = $1 AND (t.state = ANY($2) OR COALESCE(t.finished_at, t.created_at) >= $3)
            ORDER BY CASE WHEN t.state = 'needs_you' OR (t.state = ANY($2) AND le.body->>'step' = 'text' AND le.body->>'text' LIKE 'Needs you: %') THEN 0
                    WHEN t.state = ANY($2) THEN 1 WHEN t.state IN ('failed', 'cancelled') THEN 2 ELSE 3 END,
                COALESCE(t.finished_at, le.at, t.created_at) DESC
            LIMIT 50`, [requester, LISTED_OPEN, cutoff]);
        // A waiting approval reaches the Action Center as an item a person can read: the kind in plain words, the
        // agent's own name (never its id) and the thread it came from (plan HO1).
        const pending = (await approvals.list(s, requester)).filter((a) => a.state === 'pending');
        // A task that stopped at one of these approvals (it says succeeded, nothing ran) is not done: it is listed
        // once, as that approval, with its spend and the step it stopped at. Once decided or expired it is a task again.
        const pendingById = new Map(pending.map((a) => [a.id, a]));
        const held = new Map();
        for (const row of rows) {
            const at = items.stoppedAtApproval(row);
            if (at && pendingById.has(at) && pendingById.get(at).task_id === row.id) held.set(at, { row, steps: Number(row.tool_steps) });
        }
        const heldTasks = new Set([...held.values()].map((h) => h.row.id));
        // The waits (plan A2): a task that waits shows the quiet line the person reads.
        const openWaits = ctx.waits ? await ctx.waits.listOpen() : [];
        const waitFor = new Map(openWaits.map((w) => [w.task_id, w]));
        // Retry is offered only where it would start (the route above): a skill run whose skill is no longer offered,
        // or has changed, keeps Open only. A catalogue that cannot be read offers no Retry rather than a false one.
        const skillRuns = new Map();
        for (const row of rows) {
            if (!(row.skill_slug || skills.pinOf(row.task)) || !['failed', 'cancelled'].includes(row.state)) continue;
            let may = { ok: false };
            try { may = await skills.rerunnable(s, row, requester); } catch (err) { may = { ok: false }; }
            skillRuns.set(row.id, may.ok);
        }
        // A task already tried again is not offered Retry: the route answers the first new task, which is listed itself.
        const retried = await again.retriedIds(s, requester, rows.filter((row) => ['failed', 'cancelled'].includes(row.state)).map((row) => row.id));
        const tasks = rows.filter((row) => !heldTasks.has(row.id)).map((row) => items.taskItem(row, {
            lastEvent: store.parseJson(row.last_event), steps: Number(row.tool_steps),
            wait: waitFor.get(row.id) || null, now: s.now, retryable: skillRuns.get(row.id) !== false && !retried.has(row.id),
        }));
        const agents = await s.db.many('SELECT id, name FROM actor_agents WHERE owner = $1', [requester]);
        const agentName = new Map(agents.map((a) => [a.id, a.name]));
        const threadIds = pending.map((a) => a.task_id).filter(Boolean);
        const threads = threadIds.length
            ? await s.db.many('SELECT id, task FROM tasks WHERE id = ANY($1)', [threadIds])
            : [];
        const threadTitle = new Map(threads.map((t) => [t.id, items.plain(t.task, 160)]));
        const asks = pending.map((a) => items.approvalItem(a, {
            agentName: a.agent_id ? agentName.get(a.agent_id) || null : null,
            thread: a.task_id ? threadTitle.get(a.task_id) || null : null,
            held: held.get(a.id) || null,
            noteHeld: Boolean(approvals.noteOf(a, config)),
        }));
        // A payment that was made (plan HO7): the person sees it in their Action Center, with what it paid and who
        // received it. Only a recorded payment becomes a done item; a refused one stays on its pending approval card.
        const paidRows = await s.db.many("SELECT approval_id FROM actor_spends WHERE owner = $1 AND state = 'paid' AND approval_id IS NOT NULL", [requester]);
        const paidIds = new Set(paidRows.map((r) => r.approval_id));
        const paidAsks = (await approvals.list(s, requester))
            .filter((a) => a.state === 'approved' && a.kind === 'money' && paidIds.has(a.id))
            .map((a) => items.approvalItem(a, {
                agentName: a.agent_id ? agentName.get(a.agent_id) || null : null,
                thread: a.task_id ? threadTitle.get(a.task_id) || null : null,
            }));
        const scheduled = (await personal.list(s, requester))
            .filter((a) => a.status === 'active' && a.schedule !== 'off' && a.next_run_at)
            .map(items.scheduledItem);
        const noticeRows = await s.db.many('SELECT * FROM actor_device_notices WHERE owner = $1 ORDER BY created_at DESC LIMIT 50', [requester]);
        const notices = noticeRows.map((n) => items.deviceNotice(n, agentName.get(n.agent_id) || null));
        // By stage, not by time (plan 61): what waits on the person comes first and is never cut by the 50, then what
        // runs, what failed or was interrupted, what is coming up, and what is done. The tasks are read open first too.
        const all = [...tasks, ...asks, ...paidAsks, ...scheduled, ...notices].sort(items.byStage);
        res.json({ items: all.slice(0, 50) });
    });

    // The same decision the person makes on /me/approvals, for the service acting from the Action Center. Deciding an
    // already-decided request answers its current state (idempotent), never a conflict.
    r.post('/approvals/:id/decide', principal.requireCapability('actor.approval.decide'), limits.budget('actor.approval.decide'), async (req, res) => {
        if (!isService(req.principal)) return problem(req, res, 403, 'capability.denied', 'actor.approval.decide is for first-party services');
        const subject = String(req.get('x-ov-subject') || '').trim();
        if (!USER_ID.test(subject)) return problem(req, res, 400, 'subject.invalid', 'X-OV-Subject must be the approval owner\'s usr_… subject id');
        const decision = String((req.body || {}).decision || '');
        if (!['approve', 'decline'].includes(decision)) return problem(req, res, 422, 'actor.approval.invalid', 'decision must be approve or decline');
        const out = await approvals.decide(ctx, `user:${subject}`, req.params.id, decision, { idempotent: true });
        if (out.error) return problem(req, res, out.status, out.status === 404 ? 'actor.approval.not_found' : 'actor.approval.invalid', out.error);
        const named = out.row && out.row.agent_id ? await s.db.maybe('SELECT name FROM actor_agents WHERE id = $1', [out.row.agent_id]) : null;
        res.json(items.approvalItem(out.row, { agentName: named ? named.name : null }));
    });

    // ── The catalog, the contacts and the dry run ────────────
    // GET /api/v1/agents is the public agent-system catalog for no one in particular. A signed-in person's GET is
    // their own contacts instead (actor.agent-list@1, Vibe first); the explicit /agent-systems path gives them the
    // public catalog too, so the old contract stays reachable for every caller.
    r.get('/agents', limits.reads('actor.agent.read'), async (req, res) => {
        if (req.principal && req.principal.kind === 'user' && req.principal.requester) {
            const rows = await contacts.list(s, config, req.principal.requester);
            return res.json({ agents: rows.map(contacts.wire) });
        }
        return res.json(catalog.listResult(config, ctx.models));
    });
    r.get('/agent-systems', limits.reads('actor.agent.read'), (req, res) => res.json(catalog.listResult(config, ctx.models)));
    // The four presets the UI can show; data only, no person's row.
    r.get('/agents/presets', limits.reads('actor.agent.read'), (_req, res) => res.json(contacts.presets()));

    // Live per-tool and per-model numbers (stage V2-10), public: names and numbers only, and only rows with n >= 20 so
    // no one person's use shows. The brain (V2-8) reads ctx.stats directly and is not held to that floor.
    r.get('/stats/tools', limits.reads('actor.stats.read'), async (_req, res) => res.json({ tools: await ctx.stats.publicTools() }));
    r.get('/stats/models', limits.reads('actor.stats.read'), async (_req, res) => res.json({ models: await ctx.stats.publicModels() }));

    // A person's own agents live under /me: /agents stays the public catalog of agent systems (actor.agent.read).
    r.get('/me/agents', principal.requireCapability('actor.agent.manage'), (req, res, next) => owner(req, res, next), limits.reads('actor.agent.manage'), async (req, res) => {
        res.json({ agents: await personal.list(s, req.principal.requester) });
    });
    // The menu's stack (actor-characters.md §6): each agent's face, what it is doing and how many asks wait. A tiny,
    // private answer a menu may cache for 15 seconds; no instructions, memory or secret is in it.
    r.get('/me/agents/faces', principal.requireCapability('actor.agent.manage'), (req, res, next) => owner(req, res, next), limits.reads('actor.agent.manage'), async (req, res) => {
        res.set('Cache-Control', 'private, max-age=15');
        res.json({ agents: await personal.faces(s, config, req.principal.requester) });
    });

    // ── The skills registry (plan HO2, ADR-058) ───────────────────────────────────────────────────────────
    // The catalogue is public: a skill is a document anybody may read, and the listing says who published it, what
    // the scan found and whether the curator still offers it (actor.skill-listing@1).
    r.get('/skills', async (req, res) => {
        res.set('Access-Control-Allow-Origin', '*').json({ listings: await skills.catalogue(s) });
    });
    r.get('/skills/:id', async (req, res) => {
        const listing = await skills.get(s, req.params.id, req.principal && req.principal.kind === 'user' ? req.principal.requester : null);
        if (!listing) return problem(req, res, 404, 'actor.skill.not_found', 'No such skill.');
        res.json(listing);
    });

    const owner = (req, res, next) => {
        if (!req.principal.requester || !req.principal.requester.startsWith('user:')) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        return next();
    };
    // Contacts are the person's own: a service or app acting for them is not the person choosing a face or a level.
    const personOnly = (req, res, next) => {
        const p = req.principal;
        if (!p || p.kind !== 'user' || !p.requester || !p.requester.startsWith('user:')) {
            return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        }
        return next();
    };
    r.post('/me/devices/presence', principal.requireCapability('actor.approval.decide'), personOnly, async (req, res) => {
        const device = String((req.body || {}).device_id || '');
        if (!/^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(device)) return problem(req, res, 422, 'actor.device.invalid', 'A paired device id is required.');
        await s.db.query(`INSERT INTO actor_device_presence (owner, device_id, seen_at) VALUES ($1, $2, $3)
            ON CONFLICT (owner, device_id) DO UPDATE SET seen_at = EXCLUDED.seen_at`, [req.principal.requester, device, s.iso()]);
        res.status(204).end();
    });

    // HO12: only the person's own token or same-origin session can supply a device answer.
    // The uploaded photo is bound to this still-pending approval before its media id can be answered.
    r.get('/me/approvals/:id', principal.requireCapability('actor.approval.decide'), personOnly, async (req, res) => {
        const row = await approvals.get(s, req.principal.requester, req.params.id);
        if (!row) return problem(req, res, 404, 'actor.approval.not_found', 'No such request of yours.');
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        const agent = row.agent_id ? await s.db.maybe('SELECT name FROM actor_agents WHERE id = $1 AND owner = $2', [row.agent_id, req.principal.requester]) : null;
        res.json({ id: row.id, kind: row.kind, state: row.state, summary: row.summary, why: payload && payload.why || null,
            precise: Boolean(payload && payload.precise), agent: agent && agent.name || null, revoked_at: row.answer_revoked_at || null });
    });
    r.post('/me/approvals/:id/photo', principal.requireCapability('actor.approval.decide'), personOnly,
        express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '10mb' }), async (req, res) => {
            const row = await approvals.get(s, req.principal.requester, req.params.id);
            if (!row || row.kind !== 'device.camera') return problem(req, res, 404, 'actor.approval.not_found', 'No photo request of yours.');
            if (row.state !== 'pending') return problem(req, res, 409, 'actor.approval.decided', 'This request is no longer waiting.');
            if (!Buffer.isBuffer(req.body)) return problem(req, res, 422, 'actor.photo.invalid', 'Choose one JPEG, PNG or WebP photo.');
            // One photo per request, and every photo kept in Media is linked to its request, so taking it back can
            // delete it (plan item 166): a second upload is refused before it is stored, and a photo stored by an
            // upload that lost a race is deleted again.
            const taken = () => problem(req, res, 409, 'actor.photo.already_uploaded', 'This request already has a photo or was answered.');
            if (await s.db.maybe('SELECT 1 FROM actor_device_photos WHERE approval_id = $1', [row.id])) return taken();
            const out = await ctx.media.putPhoto(req.body, { mimeType: String(req.get('content-type') || '').split(';')[0].trim() });
            if (out.error) return problem(req, res, 422, 'actor.photo.invalid', out.error);
            const saved = await s.db.maybe(`INSERT INTO actor_device_photos (approval_id, owner, media_id, created_at)
                SELECT id, owner, $2, $3 FROM actor_approvals WHERE id = $1 AND owner = $4 AND state = 'pending'
                ON CONFLICT (approval_id) DO NOTHING RETURNING media_id`, [row.id, out.id, s.iso(), req.principal.requester]);
            if (!saved) {
                const gone = typeof ctx.media.deletePhoto === 'function' && await ctx.media.deletePhoto(out.id);
                if (!gone) (ctx.log || console).warn('[Actor] an unlinked device photo could not be deleted from Media:', out.id);
                return taken();
            }
            res.status(201).json({ media_id: saved.media_id });
        });
    r.post('/me/approvals/:id/answer', principal.requireCapability('actor.approval.decide'), personOnly, async (req, res) => {
        const body = req.body || {};
        if (body.decision === 'decline') {
            const out = await approvals.decide(ctx, req.principal.requester, req.params.id, 'decline');
            if (out.error) return problem(req, res, out.status, 'actor.approval.invalid', out.error);
            return res.json({ id: out.row.id, state: out.row.state });
        }
        if (body.decision !== 'answer') return problem(req, res, 422, 'actor.approval.invalid', 'Answer or decline this request.');
        const out = await approvals.answer(ctx, req.principal.requester, req.params.id, body);
        if (out.error) return problem(req, res, out.status, 'actor.approval.invalid', out.error);
        res.json({ id: out.row.id, state: out.row.state });
    });
    // Plan item 166: take back a one-time photo or location (deleted from Media, erased here, the run told).
    r.post('/me/approvals/:id/revoke', principal.requireCapability('actor.approval.decide'), personOnly, async (req, res) => {
        const out = await approvals.revokeAnswer(ctx, req.principal.requester, req.params.id);
        if (out.error) return problem(req, res, out.status, out.status === 503 ? 'actor.approval.revoke_failed' : 'actor.approval.invalid', out.error);
        res.json({ id: out.row.id, state: out.row.state, revoked_at: out.row.answer_revoked_at, run_told: Boolean(out.told) });
    });

    // ── Make your own agent: blueprints (agents.blueprint@1, agents.install@1; 2026-11-12) ──
    // A person's blueprints, the public gallery's, one version, the draft, publish, remix, the install screen, install,
    // and moving an installed agent to another version. Everything is the person's own session or an app they allowed
    // (actor.agent.manage); a blueprint they may not see is 404.
    const bpFail = (req, res, e) => {
        if (e instanceof blueprints.BlueprintError) return problem(req, res, e.status, e.code, e.message, e.errors ? { errors: e.errors.slice(0, 50) } : undefined);
        throw e;
    };
    const bpRoute = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { bpFail(req, res, e); } };
    const bpVersion = (req) => (req.query.version != null && /^[1-9][0-9]{0,5}$/.test(String(req.query.version)) ? Number(req.query.version) : null);
    // ── The gallery, signed out (openvibe.expert, plan §D item 6; 2026-11-18) ──
    // The public, published blueprints: OpenVibe's own Experts (experts/, server/agents/stock.js) and what people chose
    // to share. Anyone may read them; the list is kept a minute, so a busy gallery costs one query a minute. One Expert
    // is its latest published version (or ?version=) with the asks its install screen shows; a link-only one answers
    // to its address too, and a private one is 404.
    // Each card carries the measured grade of the version it names (plan 254, ACTOR_EXPERT_GRADES=1), or null: a card's
    // grade is never another version's. `grades` says 'ok', 'off' or 'unread'; a list whose grades could not be read is
    // kept 15 s, not a minute, so the grades come back soon; its Cache-Control (and one Expert's, and the /experts
    // page's) says 15 s at most, so no cache after Actor holds the miss for a minute either.
    // Each card also carries `price`: one run of the version the card names, on OpenVibe.Exchange's credits (plan 254,
    // expert-price.js), or null when none is known. It is worked out on each read from the kept documents, so a list
    // kept from before the switch or a stale catalog never holds an old price.
    let galleryKept = null;
    r.get('/gallery', limits.reads('actor.gallery.read'), async (req, res) => {
        // The moment the list served was taken: a fresh read's own time, else this request's. The list's age (and so its
        // Cache-Control) is measured then, not after the prices below are awaited, which would cut a fresh 15 s to 14.
        let takenAt = Date.now();
        try {
            if (!galleryKept || takenAt - galleryKept.at > galleryKept.keep) {
                const list = await blueprints.gallery(s);
                const grades = await expertChecks.galleryGrades(s, config, list);
                const items = list.map((x) => ({ card: { ...blueprints.card(x.row, x.doc), grade: grades.of(x.row) }, doc: x.doc }));
                takenAt = Date.now();
                galleryKept = { at: takenAt, keep: grades.state === 'unread' ? expertChecks.UNREAD_KEEP_MS : 60_000, grades: grades.state, items };
            }
        } catch (err) {
            if (!galleryKept) return problem(req, res, 503, 'actor.gallery.unavailable', 'The gallery could not be read just now.');
        }
        const kept = galleryKept;
        // An 'unread' list is cached downstream no longer than Actor keeps it itself (at most 15 s), never a minute.
        const cacheControl = expertChecks.galleryCache(kept.grades, kept.keep - (takenAt - kept.at));
        const prices = await Promise.all(kept.items.map((x) => (Number(x.doc.version) === x.card.version ? priceWire(ctx, x.doc) : null)));
        res.set('Cache-Control', cacheControl);
        res.json({ experts: kept.items.map((x, i) => ({ ...x.card, price: prices[i] })), grades: kept.grades });
    });
    r.get('/gallery/:id', limits.reads('actor.gallery.read'), async (req, res) => {
        let got = null;
        try { got = await blueprints.get(s, null, req.params.id, { version: bpVersion(req) }); } catch (err) {
            return problem(req, res, 503, 'actor.gallery.unavailable', 'The gallery could not be read just now.');
        }
        if (!got || got.doc.state === 'draft') return problem(req, res, 404, 'actor.blueprint.not_found', 'No such published Expert.');
        // The grade of the version answered (?version=N or the latest), the same way the list's cards carry theirs.
        const grades = await expertChecks.galleryGrades(s, config, [{ row: { id: got.row.id, latest: Number(got.doc.version) } }]);
        res.set('Cache-Control', expertChecks.galleryCache(grades.state));
        // got.doc carries the version's own state (blueprints.get): a retired version says so, and
        // `openvibe-agent run bp_…@N` (openvibe-sdk/agents/local) refuses it a new run.
        // The price is of the version this answer is (?version=, else the latest), as the Expert's page shows it; so is the grade.
        res.json({ ...blueprints.card(got.row, got.doc), blueprint: got.doc, asks: bpKit.asks(got.doc), grade: grades.of({ id: got.row.id, latest: Number(got.doc.version) }), grades: grades.state, price: await priceWire(ctx, got.doc) });
    });

    r.get('/blueprints', principal.requireCapability('actor.agent.manage'), personOnly, limits.reads('actor.agent.manage'), bpRoute(async (req, res) => {
        const scope = req.query.scope === 'public' ? 'public' : 'mine';
        const rows = await blueprints.list(s, req.principal.requester, { scope, limit: req.query.limit });
        res.set('Cache-Control', 'private, no-store');
        res.json({ scope, blueprints: rows.map((row) => blueprints.wire(row)) });
    }));
    r.post('/blueprints', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), bpRoute(async (req, res) => {
        const row = await blueprints.create(s, req.principal.requester, req.body || {});
        res.set('Location', `/api/v1/blueprints/${row.id}`);
        res.status(201).json(blueprints.wire(row, row.draft));
    }));
    r.get('/blueprints/:id', principal.requireCapability('actor.agent.manage'), personOnly, limits.reads('actor.agent.manage'), bpRoute(async (req, res) => {
        const got = await blueprints.get(s, req.principal.requester, req.params.id, { version: bpVersion(req), draft: req.query.draft === '1' });
        if (!got) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such blueprint.');
        res.set('Cache-Control', 'private, no-store');
        res.json(blueprints.wire(got.row, got.doc));
    }));
    r.put('/blueprints/:id/draft', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), bpRoute(async (req, res) => {
        const row = await blueprints.saveDraft(s, req.principal.requester, req.params.id, req.body || {});
        if (!row) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such blueprint of yours.');
        res.json(blueprints.wire(row, row.draft));
    }));
    r.post('/blueprints/:id/publish', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), bpRoute(async (req, res) => {
        const out = await blueprints.publish(s, req.principal.requester, req.params.id);
        if (!out) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such blueprint of yours.');
        res.json(blueprints.wire(out.row, out.doc));
    }));
    r.post('/blueprints/:id/remix', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), bpRoute(async (req, res) => {
        const row = await blueprints.remix(s, req.principal.requester, req.params.id, { version: bpVersion(req) });
        if (!row) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such blueprint.');
        res.set('Location', `/api/v1/blueprints/${row.id}`);
        res.status(201).json(blueprints.wire(row, row.draft));
    }));
    r.get('/blueprints/:id/asks', principal.requireCapability('actor.agent.manage'), personOnly, limits.reads('actor.agent.manage'), bpRoute(async (req, res) => {
        const out = await blueprints.asks(s, req.principal.requester, req.params.id, { version: bpVersion(req) });
        if (!out) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such blueprint.');
        res.json(out);
    }));
    r.post('/blueprints/:id/install', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), bpRoute(async (req, res) => {
        const out = await blueprints.install(s, config, req.principal.requester, req.params.id, req.body || {});
        if (!out) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such published blueprint.');
        res.set('Location', `/api/v1/agents/${out.agent.id}`);
        res.status(201).json({ agent: contacts.wire(out.agent), install: blueprints.installWire(out.install) });
    }));
    // A version of an install's Expert with its own state (its row): a retired one has no price a run.
    const versionDoc = async (inst, version) => {
        const v = await blueprints.versionOf(s, inst.blueprint_id, version);
        return v && v.doc ? { ...v.doc, state: v.state || v.doc.state } : null;
    };
    r.get('/agents/:id/install', principal.requireCapability('actor.agent.manage'), personOnly, limits.reads('actor.agent.manage'), bpRoute(async (req, res) => {
        const inst = await blueprints.installOf(s, req.principal.requester, req.params.id);
        if (!inst) return problem(req, res, 404, 'actor.install.not_found', 'That agent was not made from a blueprint.');
        // The price a run of the version that waits (plan 254), the one a yes to it is held to; null when none is known.
        // pending_price_status tells the two nulls apart: `off` (prices off, a yes carries none) from `unavailable` (on,
        // none read just now: no yes is taken until one is); `priced` with a price, null when nothing waits.
        const pendingPrice = inst.pending == null ? null : await priceWire(ctx, await versionDoc(inst, Number(inst.pending)));
        const status = inst.pending == null ? null : pendingPrice ? 'priced' : pricesOn(ctx) ? 'unavailable' : 'off';
        res.json({ ...blueprints.installWire(inst), pending_price: pendingPrice, pending_price_status: status });
    }));
    // The yes is held to the version it names (or the one pending now) and to its price a run: `price` is pending_price as
    // GET gave it, read again here. A price that moved, or one known now that the yes did not carry, moves nothing (409,
    // with the price as it is now). With prices off a yes carries none; on, with none read now, nothing moves (409
    // actor.blueprint.price_unavailable), whatever the yes carried.
    r.post('/agents/:id/install/update', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), bpRoute(async (req, res) => {
        const body = req.body || {};
        const inst = await blueprints.installOf(s, req.principal.requester, req.params.id);
        if (!inst) return problem(req, res, 404, 'actor.install.not_found', 'That agent was not made from a blueprint.');
        const target = body.version != null ? Number(body.version) : inst.pending == null ? null : Number(inst.pending);
        if (!Number.isInteger(target)) return problem(req, res, 409, 'actor.blueprint.no_update', 'There is no newer version to take.');
        const doc = await versionDoc(inst, target);
        if (!doc) return problem(req, res, 404, 'actor.blueprint.not_found', 'No such version.');
        const now = await priceWire(ctx, doc, { fresh: true });
        if (!now && pricesOn(ctx)) {
            return problem(req, res, 409, 'actor.blueprint.price_unavailable', `The price of version ${target} could not be checked just now, so nothing was moved. Try again in a moment.`, { price: null, version: target });
        }
        if (!samePrice(body.price, now)) {
            const words = now ? (now.shown ? `Version ${target} costs about ${now.shown} a run now` : `Version ${target} runs on your free allowance`) : `Prices are not shown now, so a yes to version ${target} carries none`;
            return problem(req, res, 409, 'actor.blueprint.price_changed', `${words}: say yes to that price to update.`, { price: now, version: target });
        }
        // The version checked, never one that became pending since.
        const moved = await blueprints.update(s, config, req.principal.requester, req.params.id, { ...body, version: target });
        if (!moved) return problem(req, res, 404, 'actor.install.not_found', 'That agent was not made from a blueprint.');
        res.json(blueprints.installWire(moved));
    }));

    // ── Agents as contacts (A-1) ─────────────────────────────
    // The person's own agents: list (Vibe first, created on this first read), read, create (optionally from a preset),
    // change, delete (Vibe refuses 409 actor.agent.vibe) and set the level (actor.level-change@1).
    r.post('/agents', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await contacts.create(s, config, req.principal.requester, req.body || {});
        if (!out.row) return problem(req, res, out.limit ? 429 : 422, out.limit ? 'actor.agent.limit' : 'actor.agent.invalid', out.error || 'Agent limit reached.');
        res.set('Location', `/api/v1/agents/${out.row.id}`);
        res.status(201).json(contacts.wire(out.row));
    });
    r.get('/agents/:id', principal.requireCapability('actor.agent.manage'), personOnly, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await contacts.get(s, req.principal.requester, req.params.id);
        if (!row) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (req.query.view === 'prompt-layers') {
            const notes = await personal.memory(s, req.principal.requester, row.id);
            const day = new Date().toISOString().slice(0, 10);
            const { SYSTEM } = require('../runtime/loop');
            res.set('Cache-Control', 'no-store');
            return res.json({ agent: row.id, layers: [
                { name: 'actor-system', layer: 'platform', source: 'server/runtime/loop.js', version: '1', text: SYSTEM({ date: day, plan: '(task plan is supplied at run time)' }) },
                ...personal.promptLayers(row, notes, '(task input is supplied at run time)'),
            ] });
        }
        res.json(contacts.wire(row));
    });
    r.patch('/agents/:id', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await contacts.update(s, config, req.principal.requester, req.params.id, req.body || {});
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (!out.row) return problem(req, res, 422, 'actor.agent.invalid', out.error || 'Agent invalid.');
        res.json(contacts.wire(out.row));
    });
    r.delete('/agents/:id', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await contacts.remove(s, req.principal.requester, req.params.id);
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (out.error) return problem(req, res, out.status || 409, out.code || 'actor.agent.vibe', out.error);
        res.status(204).end();
    });
    r.put('/agents/:id/level', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const body = req.body || {};
        const v = contracts.validate('actor.level-change@1', body);
        if (!v.valid) return problem(req, res, 422, 'actor.agent.invalid', (v.errors || []).map((e) => `${e.path || e.instancePath || ''} ${e.message}`.trim()).join('; ').slice(0, 500));
        const out = await contacts.setLevel(s, config, req.principal.requester, req.params.id, body.level);
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (!out.row) return problem(req, res, 422, 'actor.agent.invalid', out.error || 'Level invalid.');
        res.json(contacts.wire(out.row));
    });

    // ── An agent's soul (agents.soul@1; actor-characters.md §3) ─────────────────────────────────────────────
    // Import is the person's own write: a SOUL.md from anywhere becomes the soul, checked against the schema and
    // SDK rules; an agent never writes its own soul. A suggestion only proposes: the person accepts or dismisses it
    // through the existing suggestions decide route, and nothing changes until they do.
    r.post('/agents/:id/soul/import', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await personal.importSoul(s, config, req.principal.requester, req.params.id, (req.body || {}).soul_md);
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (out.error) return problem(req, res, out.status || 422, 'actor.agent.invalid', out.error);
        res.json(contacts.wire(out.row));
    });
    r.post('/agents/:id/soul/suggest', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await personal.addSoulProposal(s, req.principal.requester, req.params.id, (req.body || {}).patch);
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (out.error) return problem(req, res, out.status || 422, 'actor.agent.invalid', out.error);
        res.json({ words: out.words, suggestion: out.row });
    });

    // ── The one timeline behind the Dock (design 2026-11-07) ──
    // The person's own steps, newest first, with the cursor and the mode and needs-you filters the Dock's chips use.
    // Another person's entry is the same 404 as one that does not exist: the list is scoped to the caller.
    r.get('/agent/timeline', principal.requireCapability('actor.timeline.read'), owner, limits.reads('actor.timeline.read'), async (req, res) => {
        const out = await timeline.list(s, req.principal.requester, {
            cursor: req.query.cursor ? String(req.query.cursor) : null,
            mode: req.query.mode ? String(req.query.mode) : null,
            needs_you: req.query.needs_you === '1' || req.query.needs_you === 'true',
            scope: req.query.scope === 'shared' ? 'shared' : 'mine',
        });
        res.json(out);
    });

    // One step of theirs: another person's step is the same 404 as one that does not exist.
    r.get('/agent/timeline/:id', principal.requireCapability('actor.timeline.read'), owner, limits.reads('actor.timeline.read'), async (req, res) => {
        const entry = await timeline.get(s, req.principal.requester, req.params.id);
        if (!entry) return problem(req, res, 404, 'agent.timeline.not_found', 'No such step.');
        res.json(entry);
    });

    // The live update stream: every new entry of the person's own timeline as it happens.
    r.get('/agent/timeline/stream', principal.requireCapability('actor.timeline.read'), owner, async (req, res) => {
        res.set('Content-Type', 'text/event-stream');
        res.set('Cache-Control', 'no-store');
        res.set('Connection', 'keep-alive');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        const stop = timeline.subscribe(req.principal.requester, res);
        const beat = setInterval(() => { try { res.write(': beat\n\n'); } catch (err) { /* the reader is gone */ } }, 15000);
        if (beat.unref) beat.unref();
        req.on('close', () => { clearInterval(beat); stop(); });
        res.write('event: ready\ndata: {}\n\n');
    });

    // The approvals proxy: the person answers in the Dock, and the answer lands in the product that owns it
    // (Actor's own approvals here; another mode's own route there). The product is the one that decides.
    r.post('/agent/approvals/:product/:id/decide', principal.requireCapability('actor.approval.decide'), owner, limits.budget('actor.approval.decide'), async (req, res) => {
        const decision = String((req.body || {}).decision || '');
        if (!['approve', 'decline'].includes(decision)) return problem(req, res, 422, 'actor.approval.invalid', 'decision must be approve or decline');
        const product = String(req.params.product || '');
        const id = String(req.params.id || '');
        if (product === 'actor') {
            const decided = await approvals.decide(ctx, req.principal.requester, id, decision, { idempotent: true });
            if (decided.error) return problem(req, res, decided.status, decided.status === 404 ? 'actor.approval.not_found' : 'actor.approval.invalid', decided.error);
            return res.json({ product, id, state: decided.row.state });
        }
        const proxied = await timeline.proxyApproval(ctx, req, { product, id, decision });
        if (proxied.error) return problem(req, res, proxied.status || 502, proxied.code || 'actor.approval.proxy_failed', proxied.error);
        res.json({ product, id, state: proxied.state || decision });
    });

    // The kill switch: stop what the agent is doing and pause it until the person resumes it.
    r.post('/agent/kill-switch', principal.requireCapability('actor.resource.control'), owner, limits.budget('actor.resource.control'), async (req, res) => {
        const action = String((req.body || {}).action || 'stop');
        if (!['stop', 'resume'].includes(action)) return problem(req, res, 422, 'actor.agent.invalid', 'action must be stop or resume');
        const out = await timeline.killSwitch(ctx, req, action);
        res.json(out);
    });

    const loadAgent = async (req, res) => {
        const row = await personal.get(s, req.principal.requester, req.params.id);
        if (!row) problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        return row;
    };
    const failed = (req, res, out) => problem(req, res, out.limit ? 429 : 422, out.limit ? 'actor.agent.limit' : 'actor.agent.invalid', out.error || 'Agent limit reached.');

    r.post('/me/agents', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await personal.create(s, config, req.principal.requester, req.body);
        if (!out.row) return failed(req, res, out);
        res.set('Location', `/api/v1/me/agents/${out.row.id}`);
        res.status(201).json(out.row);
    });
    // One owner-scoped read for the agent sheet. Keep each section sourced from Actor's existing records.
    const agentSheet = async (req, res, agent) => {
        const [tasks, asks, schedules, memory, timelineData, rules] = await Promise.all([
            store.listTasks(s, agent.owner, { limit: 100, via: `agent:${agent.id}` }),
            s.db.many("SELECT id, kind, summary, payload, state, created_at, expires_at FROM actor_approvals WHERE owner = $1 AND agent_id = $2 ORDER BY (state = 'pending') DESC, created_at DESC LIMIT 50", [agent.owner, agent.id]),
            s.db.many('SELECT id, task, kind, schedule, state, last_run_at, last_state FROM actor_triggers WHERE owner = $1 AND agent_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC', [agent.owner, agent.id]),
            personal.memory(s, agent.owner, agent.id),
            timeline.list(s, agent.owner, { limit: 100 }),
            allows.list(s, agent.owner, agent.id),
        ]);
        const runs = await Promise.all(tasks.rows.map(async (task) => ({ id: task.id, task: task.task, state: task.state,
            created_at: task.created_at, finished_at: task.finished_at, result: task.result || null, cost_usd: Number(task.cost_usd) || 0,
            computer: await store.taskComputer(s, task) })));
        const computerRun = runs.find((run) => run.computer);
        const approvalsForAgent = asks.map((ask) => {
            const payload = typeof ask.payload === 'string' ? JSON.parse(ask.payload) : ask.payload;
            return { id: ask.id, kind: ask.kind, state: ask.state, what: ask.summary,
                why: payload && payload.why || null, touch: payload && (payload.target || payload.resource) || null,
                created_at: ask.created_at, expires_at: ask.expires_at };
        });
        res.set('Cache-Control', 'no-store').json({
            agent: { id: agent.id, name: agent.name, face: agent.face || null,
                state: agent.status === 'paused' ? 'paused' : (runs[0] && ['running', 'verifying'].includes(runs[0].state) ? 'working' : 'idle'),
                instructions: agent.instructions, voice: agent.voice || null,
                // Its Access: each step the person said it may always take, so the sheet can take one back. Only display
                // metadata leaves: the rule's id, the fixed plain label of its kind and when it was given. The exact
                // target a rule matches on (a recipient, a host, a command) is matching data and stays in Actor.
                access: rules.map((rule) => ({ id: rule.id, what: kinds.label(rule.kind), since: rule.created_at })) },
            now: runs.find((run) => ['running', 'verifying'].includes(run.state)) || null,
            work: runs, asks: approvalsForAgent,
            asks_empty: approvalsForAgent.some((ask) => ask.state === 'pending') ? null : 'Requests to approve or decline will appear here.',
            computer: computerRun ? { ...computerRun.computer, open: computerRun.computer.url || null } : null,
            schedules: [{ schedule: agent.schedule, schedule_at: agent.schedule_at || null,
                schedule_dow: agent.schedule_dow == null ? null : agent.schedule_dow,
                next_run_at: agent.next_run_at || null, last_run_at: agent.last_run_at || null,
                last_result: agent.last_skip_reason || runs.find((run) => run.finished_at)?.state || null },
                ...schedules.map((item) => ({ ...item, next_run_at: null, last_result: item.last_state || null }))],
            memory, activity: timelineData.entries.filter((entry) => tasks.rows.some((task) => entry.ref === task.id)),
        });
    };
    r.get('/me/agents/:id', principal.requireCapability('actor.agent.manage'), owner, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        if (req.query.view === 'sheet') return agentSheet(req, res, row);
        res.json(row);
    });
    // The sheet's Access, changed where it is read (plan 57): take back one step this agent may always take (the next
    // identical step asks again). Its Memory is changed through the released /me/agents/:id/memory routes below. One
    // UPDATE scoped to the person, this agent and a rule still in force confirms the revoke, so another person's agent,
    // another agent's rule, one already taken back and a second of two racing revokes are all the same 404.
    r.delete('/me/agents/:id/access/:allowId', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const gone = await allows.revoke(s, row.owner, req.params.allowId, { agentId: row.id });
        if (!gone) return problem(req, res, 404, 'actor.access.not_found', 'No such permission.');
        res.status(204).end();
    });
    // The agent's voice as a file (actor.voice@1). Another person's agent is the same 404 as one that does not exist.
    r.get('/me/agents/:id/voice', principal.requireCapability('actor.agent.manage'), owner, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const subject = (req.principal && req.principal.subject) || String((req.principal && req.principal.requester) || '').replace(/^user:/, '');
        const doc = voice.build(row, { subject });
        res.set('Content-Disposition', 'attachment; filename="voice.json"');
        res.json(doc);
    });
    // Import a voice: an actor.voice@1 document becomes a new agent, at level ask whatever the file says.
    r.post('/me/agents/import', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const body = req.body || {};
        const read = voice.read(body.voice || body.document || null);
        if (read.error) return problem(req, res, 422, 'actor.voice.invalid', read.error);
        const fields = voice.toContact(read.doc, { source: 'file' });
        const out = await contacts.create(s, config, req.principal.requester, {
            name: fields.name, face: fields.face, model: fields.model, apps: fields.apps, memory: null,
            level: fields.level, instructions: fields.instructions,
        }, { bio: fields.bio, rules: fields.rules, suggested_apps: fields.suggested_apps, voice_author: fields.voice_author, voice_author_name: fields.voice_author_name,
            voice_author_checked: fields.voice_author_checked, voice_source: fields.voice_source });
        if (!out.row) return failed(req, res, out);
        res.set('Location', `/api/v1/me/agents/${out.row.id}`);
        res.status(201).json(out.row);
    });
    r.patch('/me/agents/:id', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = await personal.update(s, config, req.principal.requester, req.params.id, req.body);
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        if (!out.row) return failed(req, res, out);
        res.json(out.row);
    });
    r.delete('/me/agents/:id', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        if (row.is_vibe) return problem(req, res, 409, 'actor.agent.vibe', 'Your Actor is your first agent and cannot be deleted.');
        await s.db.query('DELETE FROM actor_agents WHERE id = $1 AND owner = $2', [row.id, row.owner]);
        res.status(204).end();
    });
    // The skills of one agent (plan HO2): install a skill on it, or take it back. Installing grants nothing — the
    // agent's level and its approvals still decide every step. A flagged skill needs the person to say they read
    // the findings; a failed one never installs.
    r.post('/me/agents/:id/skills', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const body = req.body || {};
        const listing = await skills.rowOf(s, String(body.listing_id || body.slug || ''), req.principal.requester);
        if (!listing) return problem(req, res, 404, 'actor.skill.not_found', 'No such skill.');
        const read = body.read_findings === true || body.read_findings === '1' || body.read_findings === 'true';
        const out = await skills.install(s, { owner: req.principal.requester, agentId: row.id, listing, readFindings: read });
        if (out.error) return problem(req, res, out.status || 422, out.code === 'failed' ? 'actor.skill.failed' : 'actor.skill.invalid', out.error);
        res.set('Location', `/api/v1/me/agents/${row.id}/skills/${out.listing.id}`);
        res.status(201).json({ install: out.row, listing: out.listing });
    });
    r.delete('/me/agents/:id/skills/:listingId', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const out = await skills.remove(s, { owner: req.principal.requester, agentId: row.id, listingId: req.params.listingId });
        if (out.error) return problem(req, res, out.status || 404, 'actor.skill.not_found', out.error);
        res.status(204).end();
    });
    const BLUEPRINT_PIN = /^(bp_[A-Za-z0-9_]{1,64})@([1-9][0-9]{0,5})$/;
    const isWatchRun = (req) => Boolean(req.principal && req.principal.kind === 'app' && req.principal.via === 'service:watch');
    const validWatchKey = (key) => typeof key === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(key);
    const runDigest = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const pinOf = (body) => {
        const m = typeof body.blueprint === 'string' ? BLUEPRINT_PIN.exec(body.blueprint) : null;
        return m ? { blueprint: m[1], version: Number(m[2]) } : null;
    };
    // A pinned run's idempotency (plan 254, Link's `agent run`): the caller's key, for this agent, names one run of
    // this pin with this input. A retry after a lost reply gets that run back; the same key with another pin or
    // input is a 409, never a second run. The hash is the request as sent, not the prompt made from today's notes.
    const pinnedRunKey = (row, body, pin) => ({
        key: 'pinned-agent:' + runDigest([row.id, body.idempotency_key]),
        hash: runDigest(['pinned-agent', row.id, `${pin.blueprint}@${pin.version}`, body.input || '']),
    });
    // Authenticated read-only replay is not a new run. The app's per-address limit still covers this route.
    const replayWatchRun = async (req, res, next) => {
        const body = req.body || {};
        const viaWatch = isWatchRun(req);
        const pin = !viaWatch && body.blueprint != null ? pinOf(body) : null;
        if (!validWatchKey(body.idempotency_key) || (!viaWatch && !pin)) return next();
        const row = await loadAgent(req, res); if (!row) return;
        // A delivery's identity is its frozen request, not today's agent notes, skills or budget.
        const { key, hash } = viaWatch
            ? { key: 'watch-agent:' + runDigest([row.id, body.idempotency_key]), hash: runDigest(['watch-agent', row.id, body.watch_id, body.trigger_id, body.input || '']) }
            : pinnedRunKey(row, body, pin);
        const prior = await replayTask(s, row.owner, key, hash);
        if (prior && prior.code) return problem(req, res, prior.status, prior.code, prior.detail);
        if (prior) {
            res.set('Location', `/api/v1/tasks/${prior.task.id}`);
            return res.status(200).json({ ...(await wireTask(prior.task)), ...(pin ? { blueprint: `${pin.blueprint}@${pin.version}` } : {}) });
        }
        if (viaWatch) res.locals.watchRun = { row, key, hash };
        else res.locals.pinnedRun = { row, key, hash };
        next();
    };
    r.post('/me/agents/:id/run', principal.requireCapability('actor.agent.run'), owner, replayWatchRun, limits.budget('actor.agent.run'), async (req, res) => {
        const priorLookup = res.locals.watchRun;
        const pinnedLookup = res.locals.pinnedRun;
        const row = priorLookup ? priorLookup.row : pinnedLookup ? pinnedLookup.row : await loadAgent(req, res); if (!row) return;
        const body = req.body || {};
        // Watch wakes an agent at its trigger's level. A person pressing Run now is still origin person.
        const viaWatch = isWatchRun(req);
        if (viaWatch && body.idempotency_key != null && !validWatchKey(body.idempotency_key)) {
            return problem(req, res, 422, 'actor.task.invalid', 'Invalid Watch idempotency key.');
        }
        const trigger = viaWatch && triggers
            ? await triggers.forDelivery(row.owner, { triggerId: body.trigger_id, watchId: body.watch_id })
            : null;
        // An explicit trigger must still match this agent and subscription. A standalone Watch
        // action has no trigger_id and continues to work without a card.
        if (viaWatch && ((body.trigger_id != null && (!trigger || trigger.id !== body.trigger_id)) ||
            (trigger && (!trigger.watch_id || trigger.agent_id !== row.id || (body.watch_id != null && trigger.watch_id !== body.watch_id))))) {
            return problem(req, res, 404, 'actor.trigger.not_found', 'No matching trigger for this Watch delivery.');
        }
        if (trigger && trigger.state === 'paused') return problem(req, res, 409, 'actor.trigger.paused', 'This trigger is paused, so nothing ran. Resume it on its card.');
        if (trigger && trigger.state === 'done') return problem(req, res, 409, 'actor.trigger.done', 'This goal is done, so nothing ran.');
        // Carry the exact authorized binding, not a later unlocked read of this trigger.
        const watchDelivery = viaWatch ? {
            key: priorLookup?.key, hash: priorLookup?.hash,
            binding: trigger && { id: trigger.id, agentId: row.id, watchId: trigger.watch_id },
        } : null;
        // A run asked for by blueprint version (plan 254, Link's `agent run`): that version or nothing.
        let pin = null;
        if (body.blueprint != null) {
            pin = pinOf(body);
            if (!pin) return problem(req, res, 422, 'actor.install.pin', 'blueprint is the installed version, as bp_…@N (GET /api/v1/agents/:id/install).');
        }
        // A pinned run's key is kept (see replayWatchRun): one that is not 8-128 of A-Z a-z 0-9 . _ : - is refused, so a
        // caller that meant to retry safely never starts runs it believes are keyed.
        if (pin && !viaWatch && body.idempotency_key != null && !validWatchKey(body.idempotency_key)) {
            return problem(req, res, 422, 'actor.task.invalid', 'idempotency_key is 8 to 128 of A-Z a-z 0-9 . _ : -');
        }
        const pinnedKey = pin && !viaWatch && body.idempotency_key != null ? (pinnedLookup || pinnedRunKey(row, body, pin)) : null;
        const out = await personal.run(ctx, row, body.input || '', {
            pin,
            origin: viaWatch ? 'routine' : 'person',
            watchDelivery, idempotencyKey: watchDelivery ? watchDelivery.key : pinnedKey && pinnedKey.key,
            idempotencyHash: pinnedKey && pinnedKey.hash,
            level: trigger ? trigger.level : null,
            triggerId: trigger ? trigger.id : null,
            goal: trigger ? trigger.goal : null,
            afterInsert: req.principal && req.principal.kind === 'app' && req.principal.via === 'service:chat'
                ? async (task) => s.db.query('UPDATE tasks SET delegated_via = $1 WHERE id = $2', ['service:chat', task.id]) : null,
        });
        if (out.code) return problem(req, res, out.status, out.code, out.detail);
        res.set('Location', `/api/v1/tasks/${out.task.id}`);
        res.status(out.status).json({ ...(await wireTask(out.task)), ...(pin ? { blueprint: `${pin.blueprint}@${pin.version}` } : {}) });
    });
    r.get('/me/agents/:id/runs', principal.requireCapability('actor.agent.run'), owner, limits.reads('actor.agent.run'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
        const before = TASK_ID.test(req.query.before || '') ? req.query.before : null;
        const page = await store.listTasks(s, row.owner, { limit, before, via: `agent:${row.id}` });
        res.json({ tasks: await Promise.all(page.rows.map(wireTask)), next: page.next });
    });
    // Teach as an API (plan AD.39 item 11, §AD.33): another site, the SDK or an agent starts a lesson for one of the
    // person's agents, shown on a desk (how 'show', kind browser|desktop) or told in words (how 'words'), then practised
    // (practice until|once|off). The answer is the lesson and its task: the task's page is where the person shows it.
    const lessonOf = (x) => ({
        task_id: x.task_id, agent_id: x.agent_id, what: x.what, start_url: x.start_url || null, kind: x.desk_kind,
        how: x.source === 'words' ? 'words' : 'show', state: x.state, steps: Number(x.steps) || 0,
        practice_rounds: Number(x.practice_rounds) || 0, practice_done: Number(x.practice_done) || 0,
        proposal_id: x.proposal_id || null, created_at: x.created_at, ended_at: x.ended_at || null,
    });
    r.post('/me/agents/:id/lessons', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const b = req.body || {};
        const out = await teach.start(ctx, row, { what: b.what, url: b.url, kind: b.kind, how: b.how, words: b.words, practice: b.practice });
        if (out.code) return problem(req, res, out.status || 422, out.code, out.detail);
        const lesson = (out.session && lessonOf(out.session)) || lessonOf(await teach.session(s, out.task.id) || { task_id: out.task.id, agent_id: row.id });
        res.set('Location', `/api/v1/tasks/${out.task.id}`);
        res.status(201).json({ lesson, task: await wireTask(out.task), watch_url: `${String(config.baseUrl).replace(/\/+$/, '')}/tasks/${out.task.id}` });
    });
    r.get('/me/agents/:id/lessons', principal.requireCapability('actor.agent.manage'), owner, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
        res.json({ lessons: (await teach.sessionsOf(s, row.owner, row.id, limit)).map(lessonOf) });
    });
    // Approved routines (plan item 310, teach/routines.js): every version the agent's Link may replay, kept for good.
    // Approving a version and repairing a step are the person's own: a service or an app may record and report only.
    const routineFailed = (req, res, out) => problem(req, res, out.status, { 404: 'actor.routine.not_found', 409: 'actor.routine.conflict' }[out.status] || 'actor.routine.invalid', out.error);
    const routineVersion = (req) => ({ name: String(req.params.name), version: /^[1-9][0-9]{0,6}$/.test(req.params.version) ? Number(req.params.version) : 0 });
    r.post('/me/agents/:id/routines', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const out = await routines.record(s, { owner: row.owner, agentId: row.id, routine: (req.body || {}).routine });
        if (out.error) return routineFailed(req, res, out);
        res.status(out.created ? 201 : 200).json(routines.wire(out.row));
    });
    r.get('/me/agents/:id/routines/:name', principal.requireCapability('actor.agent.manage'), owner, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const out = await routines.list(s, row.owner, row.id, String(req.params.name));
        if (!out.versions.length) return problem(req, res, 404, 'actor.routine.not_found', 'No such routine.');
        res.json(out);
    });
    r.post('/me/agents/:id/routines/:name/:version/approve', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const out = await routines.approve(s, { owner: row.owner, agentId: row.id, ...routineVersion(req) });
        if (out.error) return routineFailed(req, res, out);
        res.json(routines.wire(out.row));
    });
    r.post('/me/agents/:id/routines/:name/:version/receipt', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const { name, version } = routineVersion(req);
        const out = await routines.report(s, { owner: row.owner, agentId: row.id, receipt: { ...(req.body || {}), routine: name, version } });
        if (out.error) return routineFailed(req, res, out);
        res.json({ version: routines.wire(out.row), repair: out.repair });
    });
    r.post('/me/agents/:id/routines/:name/:version/repair', principal.requireCapability('actor.agent.manage'), personOnly, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const b = req.body || {};
        const out = await routines.repair(s, { owner: row.owner, agentId: row.id, ...routineVersion(req), step: String(b.step || ''), match: b.match });
        if (out.error) return routineFailed(req, res, out);
        res.status(out.created ? 201 : 200).json({ version: routines.wire(out.row), change: out.change });
    });
    // Suggestions the agent made for its instructions (agents/personal.js): list, then apply, dismiss or undo one.
    r.get('/me/agents/:id/suggestions', principal.requireCapability('actor.agent.manage'), owner, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await personal.get(s, req.principal.requester, req.params.id);
        if (!row) return problem(req, res, 404, 'actor.agent.not_found', 'No such agent.');
        res.json({ suggestions: await personal.proposals(s, row.owner, row.id) });
    });
    r.post('/me/agents/:id/suggestions/:pid/:action', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const out = req.params.action === 'keep'
            ? await personal.keepSkillProposal(s, req.principal.requester, req.params.id, req.params.pid, req.body || {}, { readFindings: (req.body || {}).read_findings === true })
            : await personal.decide(s, req.principal.requester, req.params.id, req.params.pid, req.params.action, { person: req.principal.kind === 'user' });
        if (out.error) return problem(req, res, out.status, out.status === 404 ? 'actor.agent.not_found' : 'actor.agent.invalid', out.error);
        res.json({ suggestion: out.row, agent: out.agent, ...(out.listing ? { listing: out.listing } : {}) });
    });
    r.get('/me/agents/:id/memory', principal.requireCapability('actor.agent.manage'), owner, limits.reads('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (row) res.json({ memory: await personal.memory(s, row.owner, row.id) });
    });
    r.post('/me/agents/:id/memory', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const out = await personal.addMemory(s, row.owner, row.id, (req.body || {}).text);
        if (!out.row) return failed(req, res, out);
        res.status(201).json(out.row);
    });
    r.patch('/me/agents/:id/memory/:mem', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        if (!memoryStore.MEM_ID.test(String(req.params.mem || ''))) return problem(req, res, 404, 'actor.agent.not_found', 'No such note.');
        const found = await s.db.maybe('SELECT id FROM actor_agent_memory WHERE id = $1 AND agent_id = $2 AND owner = $3', [req.params.mem, row.id, row.owner]);
        if (!found) return problem(req, res, 404, 'actor.agent.not_found', 'No such note.');
        const out = await memoryStore.edit(s, row.owner, found.id, { text: (req.body || {}).text });
        if (!out) return problem(req, res, 404, 'actor.agent.not_found', 'No such note.');
        if (out.error) return problem(req, res, 422, 'actor.agent.invalid', out.error);
        res.json(out.row);
    });
    r.delete('/me/agents/:id/memory/:mem', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        const gone = personal.MEM_ID.test(req.params.mem) ? await memoryStore.forget(s, row.owner, { id: req.params.mem, agentId: row.id }) : [];
        if (!gone.length) return problem(req, res, 404, 'actor.agent.not_found', 'No such note.');
        res.status(204).end();
    });
    r.delete('/me/agents/:id/memory', principal.requireCapability('actor.agent.manage'), owner, limits.budget('actor.agent.manage'), async (req, res) => {
        const row = await loadAgent(req, res); if (!row) return;
        await memoryStore.forget(s, row.owner, { agentId: row.id });
        res.status(204).end();
    });

    // The model choice is the person's own too, with its own 404 code.
    const modelOnly = (req, res, next) => {
        const p = req.principal;
        if (!p || p.kind !== 'user' || !p.requester || !p.requester.startsWith('user:')) {
            return problem(req, res, 404, 'actor.model.not_found', 'No such setting.');
        }
        return next();
    };

    // ── The person's model choice (plan L55 C3) ─────────────────────────────────
    // Which model their tasks run on: 'auto' (Actor decides, as today), 'openvibe' (OpenVibe's own keys, through
    // OpenVibe.AI) or 'own:<provider>' (their OWN key for that provider, sealed in OpenVibe.AI's vault — a key never
    // reaches Actor, and Actor never stores one).
    //
    // The person's own session or token, never a service: what a person spends their own key on is theirs to choose.
    // (A service token may read it — it must know which provider to ask for — but not change it.)
    r.get('/me/model', principal.requireCapability('actor.model.manage'), modelOnly, limits.reads('actor.model.manage'), async (req, res) => {
        const row = await modelPrefs.get(s, req.principal.requester);
        // The providers the person allowed THIS service to use their own key for, and that they hold a key for:
        // names only, never key material. Null when OpenVibe.AI does not say (the person allowed us nothing yet).
        const subject = String(req.principal.requester || '').replace(/^user:/, '');
        const keys = ctx.models && typeof ctx.models.allowedKeys === 'function' ? await ctx.models.allowedKeys(subject) : null;
        res.json({ ...modelPrefs.wire(row), keys });
    });

    r.put('/me/model', principal.requireCapability('actor.model.manage'), modelOnly, limits.budget('actor.model.manage'), async (req, res) => {
        const body = req.body || {};
        // Where it runs (plan L55 C3) may come alone or with the model choice.
        if (body.runs_on !== undefined) {
            const r = await modelPrefs.setRunsOn(s, req.principal.requester, body.runs_on);
            if (r.error) return problem(req, res, 422, 'actor.model.invalid', r.error);
            if (body.choice === undefined && body.model === undefined) return res.json({ ...modelPrefs.wire(await modelPrefs.get(s, req.principal.requester)), keys: null });
        }
        const out = await modelPrefs.put(s, req.principal.requester, body, { exactIds: Boolean(config.ai && config.ai.catalog) });
        if (out.error) return problem(req, res, 422, 'actor.model.invalid', out.error);
        res.json({ ...modelPrefs.wire(out.row), keys: null });
    });
    r.post('/route', limits.budget('actor.route'), (req, res) => {
        const b = req.body || {};
        if (typeof b.task !== 'string' || !b.task.trim() || b.task.length > 20000) return problem(req, res, 422, 'actor.task.invalid', 'task: the instruction in plain words (1 to 20000 characters)');
        const mode = b.mode == null ? 'balanced' : b.mode;
        if (!MODES.includes(mode)) return problem(req, res, 422, 'actor.mode.invalid', `mode: one of ${MODES.join(', ')}`);
        if (b.agent != null && !catalog.byId(b.agent)) return problem(req, res, 422, 'actor.agent.unknown', `no agent "${String(b.agent).slice(0, 64)}"; GET /api/v1/agent-systems lists them`);
        // The dry run classifies by the free heuristic: it never spends anything.
        const cls = heuristic(b.task);
        res.json({ class: cls, ...route({ cls, mode, agent: b.agent || null, budgetUsd: config.allowance.perTaskUsd, config }) });
    });

    // ── Tasks ────────────────────────────────────────────────
    // A delegated caller (a service acting for the person) owns only the person's tasks it started itself.
    const owns = (p, row) => row && ((row.requester === p.requester && (!p.via || row.via === p.via || row.delegated_via === p.via)) || (p.project && row.project_id === p.project));
    async function load(req, res, { delegated = false } = {}) {
        if (!TASK_ID.test(req.params.id)) { problem(req, res, 404, 'actor.task.not_found', 'No such task.'); return null; }
        const row = await store.getTask(s, req.params.id);
        // A service acting for the person (the Action Center's Cancel, plan A2) may reach that person's task:
        // the token carries the capability and the request names the person in X-OV-Subject.
        const mine = delegated
            ? row && req.principal && row.requester === req.principal.requester
            : owns(req.principal, row);
        if (!mine) { problem(req, res, 404, 'actor.task.not_found', 'No such task.'); return null; }
        return row;
    }
    const wire = (row) => store.toWire(row, { baseUrl: config.baseUrl });
    // A task is a thread (A-1): add the contact it runs as, that contact's level and the effective level (the higher
    // of the agent's and the person's own parent chain). Without a contact (a service or project task) they are absent.
    const wireTask = async (row) => {
        const out = wire(row);
        let agent = null;
        try { agent = await contacts.agentForTask(s, config, row); } catch (err) { agent = null; }
        if (agent) {
            out.agent_id = agent.id;
            out.agent_level = agent.level || 'ask';
        } else if (row.agent_id) {
            out.agent_id = row.agent_id;
        }
        out.level = row.level || 'ask';
        try { out.effective_level = await contacts.effectiveLevelFor(s, row, agent); } catch (err) { out.effective_level = out.level; }
        // An existing task gets its assignment root the first time it is read (plan §12 A-2), never by a backfill.
        try { await assignments.ensureForTask(s, config, row); } catch (err) { /* the task still reads */ }
        return out;
    };

    // One catalogue skill starts an ordinary task with the person's own approval level. Its prompt is pinned to
    // this run, so editing the catalogue later never changes a task already under way.
    r.post('/runs', principal.requireCapability('actor.skill.run'), limits.budget('actor.task.create'), async (req, res) => {
        const b = req.body || {};
        const listing = await skills.get(s, String(b.skill || ''), req.principal.requester);
        if (!listing) return problem(req, res, 404, 'actor.skill.not_found', 'No such skill.');
        const may = skills.installability(listing);
        if (!may.ok || listing.skill.runs !== 'prompt') return problem(req, res, 422, 'actor.skill.not_runnable', may.ok ? 'This skill needs a sandbox runner.' : may.why);
        if (b.input != null && (typeof b.input !== 'object' || Array.isArray(b.input))) return problem(req, res, 422, 'actor.skill.input', 'Input must be an object.');
        const input = JSON.stringify(b.input || {});
        if (input.length > 4000) return problem(req, res, 422, 'actor.skill.input', 'Input is too long.');
        const mode = b.choice && b.choice.mode || 'balanced';
        if (!['cheapest','balanced','best','fastest','private'].includes(mode) || (b.choice && Object.keys(b.choice).some((k) => k !== 'mode')))
            return problem(req, res, 422, 'actor.skill.choice', 'Choose one task mode.');
        const doc = listing.skill;
        const task = `Use the skill “${doc.name}” (${doc.slug}@${doc.version}) for this request.\n\n${doc.instructions}\n\nPerson's input: ${input}\n\nAsk the person for missing details before acting. Keep the result for their review.`;
        if (task.length > 20000) return problem(req, res, 422, 'actor.skill.input', 'This skill and input are too long together.');
        const out = await createTask({ s, config, engine, webhooks, principal: req.principal, body: { task, mode }, personToken: watchToken(req), timezone: req.cookies && req.cookies.ov_tz ? String(req.cookies.ov_tz).slice(0, 64) : null });
        if (out.code) return problem(req, res, out.status, out.code, out.detail);
        const subjectTitle = typeof b.input?.title === 'string' ? b.input.title.replace(/\s+/g,' ').trim().slice(0,160) : null;
        await s.db.query('UPDATE tasks SET skill_slug = $1, skill_name = $2, skill_subject_title = $3 WHERE id = $4', [doc.slug, doc.name, subjectTitle, out.task.id]);
        res.set('Location', `/api/v1/tasks/${out.task.id}`);
        return res.status(out.status).json({ run: { ...(await wireTask(out.task)), skill: doc.slug, subject: subjectTitle || doc.name } });
    });

    r.post('/tasks', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), async (req, res) => {
        if (req.body && req.body.setup) return startSetupTask(req, res);
        const out = await createTask({ s, config, engine, webhooks, principal: req.principal, body: req.body || {}, personToken: watchToken(req), timezone: req.cookies && req.cookies.ov_tz ? String(req.cookies.ov_tz).slice(0, 64) : null });
        if (out.code) {
            if (out.retryAfter) res.set('Retry-After', String(out.retryAfter));
            return problem(req, res, out.status, out.code, out.detail);
        }
        if (out.status === 201) res.set('Location', `/api/v1/tasks/${out.task.id}`);
        if (out.status === 201 && req.principal.kind === 'user' && !out.task.via && triggers && triggers.onMessage) {
            await triggers.onMessage({ owner: triggerOwner(req), agentId: out.task.agent_id, text: out.task.task,
                conversation: `chat:${out.task.id}`, turnTaskId: out.task.id, place: `/chat/${out.task.id}` });
        }
        // The signing secret, to its creator only, in this answer (and an idempotent repeat of it) and never again.
        return res.status(out.status).json({ ...(await wireTask(out.task)), ...(out.task.webhook_secret ? { webhook_secret: out.task.webhook_secret } : {}) });
    });

    /**
     * Setup done by your agent (plan §AB.44): a task that sets up one provider key for the person's OpenVibe, with the
     * one-time grant they made on Network's guided setup. The person's own token only (never an app). The grant id stays
     * in memory beside the task (server/setup/grants.js); the task's text never carries it.
     *   POST /api/v1/tasks { setup: { grant: 'sgr_…', keys: ['deepseek.api_key'], provider: 'deepseek', label?: 'DeepSeek', get_it_at: 'https://…' } }
     */
    async function startSetupTask(req, res) {
        const p = req.principal;
        if (!p || p.kind !== 'user' || p.via) return problem(req, res, 403, 'actor.setup.person_only', 'Only the person sets up their own keys.');
        const b = req.body && req.body.setup && typeof req.body.setup === 'object' ? req.body.setup : {};
        const setupGrants = require('../setup/grants');
        const provider = String(b.provider || '').toLowerCase();
        const keys = Array.isArray(b.keys) ? b.keys.map(String) : [];
        if (!setupGrants.GRANT_ID.test(String(b.grant || '')) || !keys.length || keys.length > 4) return problem(req, res, 422, 'actor.setup.grant', 'A setup grant and its key are needed.');
        if (!setupGrants.KEY_SHAPES[provider]) return problem(req, res, 422, 'actor.setup.provider', 'Your agent cannot read this provider\'s keys from its page yet: paste it in Setup.');
        let url;
        try { url = new URL(String(b.get_it_at || '')); } catch { url = null; }
        if (!url || url.protocol !== 'https:') return problem(req, res, 422, 'actor.setup.page', 'The page where the key is made is needed (https).');
        const label = String(b.label || provider).replace(/[^\p{L}\p{N} ._()-]+/gu, '').slice(0, 60) || provider;
        const task = `Set up your person's ${label} key for OpenVibe.\n\n`
            + `1. Open ${url.href} in your own browser on a private desk (computer_browser with desk "private").\n`
            + '2. Whenever the page asks to sign in, to verify (a code, 2FA), to solve a CAPTCHA, to pay or to accept terms, hand the desk to your person (hand_to_person) with one plain sentence of what to do, and wait for them to give it back. Never type a password or payment details yourself.\n'
            + '3. Create a new API key named "OpenVibe" with the rights the page offers by default.\n'
            + '4. As soon as the page shows the new key, call setup_save_key with the same machine and desk. Never read the page, take a screenshot, copy or type the key yourself: the tool reads it and saves it.\n'
            + `5. Tell your person the ${label} key is saved (with the four characters the tool gives), or what stopped you.`;
        const out = await createTask({ s, config, engine, webhooks, principal: p, body: { task, mode: 'balanced' }, personToken: watchToken(req), timezone: req.cookies && req.cookies.ov_tz ? String(req.cookies.ov_tz).slice(0, 64) : null });
        if (out.code) return problem(req, res, out.status, out.code, out.detail);
        setupGrants.remember(out.task.id, { grantId: b.grant, keys, provider, label });
        res.set('Location', `/api/v1/tasks/${out.task.id}`);
        return res.status(out.status).json({ ...(await wireTask(out.task)), setup: { provider, label, keys } });
    }

    r.get('/tasks', principal.requireCapability('actor.task.list'), limits.reads('actor.task.list'), async (req, res) => {
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
        const before = typeof req.query.before === 'string' && TASK_ID.test(req.query.before) ? req.query.before : null;
        const page = await store.listTasks(s, req.principal.requester, { limit, before, via: req.principal.via || null });
        res.json({ tasks: await Promise.all(page.rows.map(wireTask)), next: page.next });
    });

    r.get('/tasks/:id', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const loaded = await load(req, res);
        if (!loaded) return;
        // A hand-off Actor stopped following while Codes still had it: its owner's read asks Codes where it stands now.
        const row = typeof engine.refreshHandoff === 'function' ? await engine.refreshHandoff(loaded, req.principal.requester).catch(() => loaded) : loaded;
        const out = await wireTask(row);
        // Waiting for its person on its desk (Desks plan D4): what, and the link to the desk.
        const needs = await store.needsYou(s, row);
        if (needs) out.needs_you = needs;
        // The desk it works on now, to watch live and take over (Desks plan).
        const desk = await store.taskDesk(s, row);
        if (desk) out.desk = desk;
        // The Computer it opened (plan 2026-11-07: one id across Surf, the Dock and Actor), read from its own steps.
        const computer = await store.taskComputer(s, row);
        if (computer) out.computer = { ...computer, driving: driving.is(row.id, s.now()) };
        res.json(out);
    });

    // The task's journal as an ATIF trajectory (item 90): owner-only in the strict sense — the person
    // themselves (a user principal whose requester is the task's requester). A Dock sign-in never reaches the
    // handler: requireCapability refuses it (403 scope.denied), as on every capability-guarded route. Project
    // and delegated readers who may read the task itself are refused here: an export is a training handoff,
    // not a read. Reads the detailed journal (call ids, args and the stored safe observations).
    r.get('/tasks/:id/atif', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        if (!TASK_ID.test(req.params.id)) return problem(req, res, 404, 'actor.task.not_found', 'No such task.');
        const row = await store.getTask(s, req.params.id);
        const p = req.principal;
        if (!row || !p || p.kind !== 'user' || p.requester !== row.requester) return problem(req, res, 404, 'actor.task.not_found', 'No such task.');
        res.set('Content-Disposition', `attachment; filename="${row.id}.atif.json"`);
        res.json(atif.buildTrajectory(row, await store.eventsDetailed(s, row.id, 0, { observations: true }), { agentVersion: require('../../package.json').version }));
    });

    // Only the task owner's own Bearer may mint a view ticket. A session or delegated token cannot.
    r.post('/tasks/:id/view-ticket', principal.requireCapability('actor.task.view_ticket'), limits.reads('actor.task.view_ticket'), async (req, res) => {
        const p = req.principal;
        if (p.kind !== 'user' || p.viaSession || !req.get('authorization')?.startsWith('Bearer ')) return res.sendStatus(403);
        try {
            const row = await store.getTask(s, req.params.id);
            if (!row || row.requester !== p.requester) return res.sendStatus(404);
            const issued = await tickets.issue(s, row);
            res.json({ url: `${config.baseUrl}/embed/task/${encodeURIComponent(row.id)}?t=${issued.ticket}`, expires_at: issued.expires_at });
        } catch { ctx.log.warn('[Actor] task view issue failed', req.params.id); res.sendStatus(503); }
    });

    // A still is its task's person's, and nobody else's: a signed-out visitor and an app token get the same 404 as a
    // task that does not exist (never a 401 that would confirm one).
    const stillPerson = (req, res, next) => ((req.principal && req.principal.kind === 'user') ? next() : problem(req, res, 404, 'actor.task.not_found', 'No such task.'));

    // ── See it work (W1): the task's desk, its private Live stream, the person's control, and the replay ─────────
    // One description of where a task's desk is, from its own steps: a Link desk on the person's machine, or a Run
    // session on a desk host. Nothing here trusts the model; the desk and the Computer are read from tool events.
    // Take this page (plan 129): the switch is on and the caller is the task's own person, signed in themself (never an
    // app, a Dock or a service acting for them). The desks list and the take-page route both ask this.
    const pageTaker = (req, row) => Boolean(handTab.enabled(config) && row && req.principal && req.principal.kind === 'user'
        && !req.principal.via && String(row.requester).startsWith('user:') && req.principal.requester === row.requester);
    async function deskTarget(row) {
        const computer = await store.taskComputer(s, row);
        const desk = await store.taskDesk(s, row);
        if (computer && computer.session_id) {
            return { id: `run:${computer.session_id}`, where: 'run', session_id: computer.session_id,
                machine: null, desk: null, kind: 'browser', computer, label: computer.where === 'yours' ? `${computer.machine || 'Your computer'} · a desk host` : 'OpenVibe computer' };
        }
        const place = desk && store.deskPlace(desk.url);
        if (!place) return null;
        return { id: `link:${place.machine}:${place.desk}`, where: 'link', session_id: null, machine: place.machine,
            desk: place.desk, kind: desk.kind || 'desktop', computer, label: `${(computer && computer.machine) || 'Your PC'} · ${place.desk === 'main' ? 'your screen' : 'its own desk'}` };
    }
    async function browserUrlOf(row) {
        const events = await store.eventsAfter(s, row.id, 0);
        for (let i = events.length - 1; i >= 0; i--) {
            const e = events[i];
            if (e && e.kind === 'output' && e.step === 'tool_result' && e.tool === 'computer_browser' && !e.is_error) {
                try { const d = JSON.parse(e.text || '{}'); if (d && typeof d.url === 'string' && /^https?:\/\//.test(d.url)) return d.url.slice(0, 500); } catch { /* not JSON */ }
            }
        }
        return null;
    }
    async function deskView(row, req, target) {
        const token = personToken(req);
        const desk = await store.taskDesk(s, row);
        let live = null;
        if (target.where === 'link' && desk && desk.stream && desk.stream.id && token && ctx.live && ctx.live.enabled) {
            const view = await ctx.live.viewTicket(token, desk.stream.id).catch(() => null);
            // The embed must be Live's own, never an address another service convinced it to return.
            let embed = null;
            try {
                const u = new URL(String(view && view.page_url || ''));
                const expected = new URL(String(ctx.live.publicBase || 'https://openvibe.live'));
                if (/^https?:$/.test(u.protocol) && u.origin === expected.origin) embed = u.href;
            } catch { embed = null; }
            if (view && !view.error && embed) {
                live = { stream_id: desk.stream.id, embed_url: embed, page_url: embed, visibility: desk.stream.visibility || 'private', expires_at: view.expires_at || null };
            }
        }
        const pictures = await stills.list(s, row.id).catch(() => []);
        const last = pictures.length ? pictures[pictures.length - 1] : null;
        return {
            id: target.id, where: target.where, machine: target.machine, desk: target.desk, kind: target.kind,
            label: target.label, browser_url: target.where === 'link' ? await browserUrlOf(row) : null,
            width: (last && last.width) || 1280, height: (last && last.height) || 800,
            live,
            still: target.where === 'run' ? `${config.baseUrl}/api/v1/tasks/${row.id}/still` : `${config.baseUrl}/api/v1/tasks/${row.id}/desk-still?desk=${encodeURIComponent(target.desk || 'private')}`,
            driving: driving.is(row.id, s.now()),
            // Take this page (plan 129): offered exactly when the take-page route below would take it.
            take_page: pageTaker(req, row) && target.where === 'link',
            // A teach session (plan §AD.33): the viewer says "Show it" and "Done", and offers private typing.
            teaching: await teach.session(s, row.id).then((t) => Boolean(t && ['started', 'watching'].includes(t.state))).catch(() => false),
        };
    }
    r.get('/tasks/:id/desks', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const target = await deskTarget(row);
        res.json({ desks: target ? [await deskView(row, req, target)] : [] });
    });

    // The still fallback: Link's screen through Bot (at most once a second, served from a one-frame cache), or Run's
    // session still. Only the task's own person; a picture must never confirm a task or a desk exists.
    const stillFrame = new Map();   // task id -> { at, type, bytes }
    r.get('/tasks/:id/desk-still', stillPerson, principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const target = await deskTarget(row);
        if (!target) return problem(req, res, 404, 'actor.task.no_still', 'This task has no desk picture.');
        if (target.where === 'run') return problem(req, res, 404, 'actor.task.no_still', 'Use the session still.');
        const key = `${row.id}:${target.desk}`;
        const kept = stillFrame.get(key);
        const at = Date.now();
        if (kept && at - kept.at < 1000) {
            res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff'); res.type(kept.type).send(kept.bytes); return;
        }
        const shot = await ctx.computers.screen(row.requester.slice(5), target.machine, { desk: target.desk, maxWidth: 640 });
        if (!shot || shot.error) return problem(req, res, 502, 'actor.task.no_still', (shot && shot.error) || 'The desk sent no picture.');
        const type = shot.format === 'png' ? 'image/png' : 'image/jpeg';
        const bytes = Buffer.from(String(shot.content_b64 || ''), 'base64');
        if (!bytes.length) return problem(req, res, 502, 'actor.task.no_still', 'The desk sent no picture.');
        stillFrame.set(key, { at, type, bytes });
        while (stillFrame.size > 500) stillFrame.delete(stillFrame.keys().next().value);
        res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff'); res.type(type).send(bytes);
    });

    // The person's own input on the picture (Link: their token at Bot; Run: the session's person-commands route).
    r.post('/tasks/:id/desks/:desk/input', principal.requireCapability('actor.task.create'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        // The person's own input, so the person themselves, as Take over asks (handoff below): never a service or app
        // acting for them, even one that started this task, which would type on their desk as them while they drive.
        if (!req.principal || req.principal.kind !== 'user' || req.principal.requester !== row.requester) return problem(req, res, 403, 'actor.task.person_only', 'Only the person whose task this is can use its desk.');
        if (!store.OPEN.includes(row.state)) return problem(req, res, 409, 'actor.task.ended', 'This task has ended: its desk is gone.');
        if (!driving.is(row.id, s.now())) return problem(req, res, 409, 'actor.task.not_driving', 'Take over the desk before using it.');
        const target = await deskTarget(row);
        if (!target || target.id !== String(req.params.desk || '')) return problem(req, res, 404, 'actor.task.no_computer', 'This task has no such desk.');
        const subject = row.requester.slice(5);
        const { private: typedPrivate, ...body } = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        // Teach (plan §AD.33): every input the person sends is a step of the task the agent can learn from. In a teach
        // session what they type is kept for the skill (unless private) and a click keeps the picture they clicked on;
        // on any other desk only the shape of the step is kept, and a picture only when one was already at hand.
        const lesson = await teach.session(s, row.id).catch(() => null);
        const teaching = Boolean(lesson && ['started', 'watching'].includes(lesson.state));
        const grab = async () => {
            const kept = stillFrame.get(`${row.id}:${target.desk}`);
            if (kept && Date.now() - kept.at < 2500) return { data: kept.bytes, format: kept.type === 'image/png' ? 'png' : 'jpeg' };
            if (!teaching) return null;
            if (target.where === 'run') {
                const shot = await ctx.computers.still(subject, target.session_id).catch(() => null);
                return shot && !shot.error && shot.bytes ? { data: shot.bytes, format: shot.type === 'image/png' ? 'png' : 'jpeg' } : null;
            }
            const shot = await ctx.computers.screen(subject, target.machine, { desk: target.desk, maxWidth: 1280 }).catch(() => null);
            return shot && !shot.error && shot.content_b64 ? { data: shot.content_b64, format: shot.format === 'png' ? 'png' : 'jpeg', width: shot.width, height: shot.height } : null;
        };
        const log = ctx.log || console;
        await recorder.record(s, row.id, body, { keep: teaching, private: typedPrivate === true, grab, log }).catch((err) => log.warn && log.warn('[Actor] teach: a step was not recorded:', row.id, err && err.message));
        let out;
        if (target.where === 'run') out = await ctx.computers.personSession(subject, target.session_id, 'input', { kind: 'input', value: body }).catch((err) => ({ error: (err && err.message) || 'the session refused it' }));
        else {
            const token = personToken(req);
            if (!token) return problem(req, res, 401, 'actor.task.sign_in', 'Sign in again: your own session is needed to use the desk.');
            out = await ctx.computers.personInput(subject, token, target.machine, { ...body, desk: target.desk });
        }
        if (!out || out.error) return problem(req, res, 502, 'actor.task.input_failed', (out && out.error) || 'The desk did not take that.');
        return res.json({ done: true, action: out.action || body.action || null });
    });

    r.get('/tasks/:id/replay', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        res.json({ task_id: row.id, steps: await replay.steps(s, row, { baseUrl: config.baseUrl }) });
    });
    r.get('/tasks/:id/replay/trajectory.json', stillPerson, principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        if (row.requester !== req.principal.requester) return problem(req, res, 404, 'actor.task.not_found', 'No such task.');
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        const trajectory = await actionTrajectory(s, row.id);
        if (!trajectory) return res.status(204).end();
        return res.attachment('trajectory.json').json(trajectory);
    });
    r.get('/tasks/:id/replay/:seq/still', stillPerson, principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const seq = Number.parseInt(req.params.seq, 10);
        if (!Number.isInteger(seq) || seq < 1) return problem(req, res, 404, 'actor.task.no_still', 'No such picture.');
        const shot = await stills.get(s, row.id, seq);
        if (!shot || !shot.bytes) return problem(req, res, 404, 'actor.task.no_still', 'No such picture.');
        const bytes = Buffer.isBuffer(shot.bytes) ? shot.bytes : Buffer.from(shot.bytes);
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Type', shot.mime);
        res.set('Content-Length', String(bytes.length));
        return res.status(200).end(bytes);
    });

    // Take over / Give it back (plan 2026-11-07; See it work, W1): the person drives the desk they were handed, the
    // agent's input is refused while they do, and the task's timeline gets one hand-off step. A Run desk's lease is
    // really taken and given back; a Link desk's input is the person's own (their token at Bot). A note handed back is
    // the person's own message to the run.
    async function handoff(req, res, { take, deskId = null, note = null }) {
        const row = await load(req, res);
        if (!row) return;
        // The desk is the person's own: the person themselves (their session or their own token), never a service or
        // app acting for them, even one that started this task. It would take or free their Run lease and steer the task.
        if (!req.principal || req.principal.kind !== 'user' || req.principal.requester !== row.requester) return problem(req, res, 403, 'actor.task.person_only', 'Only the person whose task this is can take over its desk or hand it back.');
        if (!store.OPEN.includes(row.state)) return problem(req, res, 409, 'actor.task.ended', 'This task has ended: its Computer is gone.');
        const computer = await store.taskComputer(s, row);
        const desk = await store.taskDesk(s, row);
        if (!computer && !desk) return problem(req, res, 409, 'actor.task.no_computer', 'This task has no Computer to hand over.');
        if (!String(row.requester).startsWith('user:')) return problem(req, res, 409, 'actor.task.no_person', 'A Computer is a person\'s: sign in as the task\'s own person to take it.');
        const target = await deskTarget(row);
        if (deskId && (!target || target.id !== deskId)) return problem(req, res, 404, 'actor.task.no_computer', 'This task has no such desk.');
        const subject = row.requester.slice(5);
        if (target && target.where === 'run' && ctx.computers.personSession) {
            // Giving it back is the person's own act: it goes to Run with their own sign-in, never as Actor's service.
            const token = take ? null : ownNetworkToken(req);
            if (!take && !token) return problem(req, res, 401, 'actor.task.sign_in', 'Sign in again: your own sign-in is needed to give the desk back.');
            const lease = take
                ? await ctx.computers.personSession(subject, target.session_id, 'take').catch((err) => ({ error: err.message }))
                : await ctx.computers.personSession(subject, target.session_id, 'back', {}, { token }).catch((err) => ({ error: err.message, status: err.status }));
            if (lease && lease.error && lease.status === 401) return problem(req, res, 401, 'actor.task.sign_in', 'Sign in again: your own sign-in is needed to give the desk back.');
            if (lease && lease.error) return problem(req, res, 502, 'actor.session.control_failed', lease.error);
        }
        const at = s.iso();
        const now = take ? (driving.take(row.id, s.now()), true) : (driving.give(row.id), false);
        // The same call again (a double click, a retry, a replay) changes nothing more: one step per hand-off, and a
        // hand-back steers the task once. The lease above is idempotent and stays. The task's row is locked while the
        // newest hand-off is read and the new one written, so two calls at once are one after the other: the second
        // sees the first's step. Only the call that wrote it steers.
        const event = await s.tx(async () => {
            await s.db.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [row.id]);
            const last = await store.lastHandoff(s, row.id);
            if (take ? last === 'take' : last !== 'take') return null;
            return store.appendEvent(s, row.id, {
                at, kind: 'output', step: 'handoff',
                text: now ? 'You took over the desk. The agent waits until you give it back.' : 'You gave the desk back. The agent goes on.',
                ...(computer ? { computer } : {}),
            });
        });
        if (!event) {
            const same = await wireTask(row);
            if (computer) same.computer = { ...computer, driving: Boolean(now) };
            if (desk) same.desk = desk;
            return res.json(same);
        }
        if (!take && typeof note === 'string' && note.trim()) {
            await engine.steer(row.id, note.trim().slice(0, 1000)).catch(() => null);
        }
        stream.publish(row.id, event);
        try {
            await timeline.upsert(s, row.requester, {
                step_id: `${row.id}:takeover`, mode: 'browse', product: 'actor', ref: row.id,
                title: now ? 'You took over the desk' : 'You gave the desk back',
                status: now ? 'running' : 'done', started_at: now ? at : undefined, ended_at: now ? null : at,
                placement: computer ? { where: computer.machine, why: now ? 'you are driving the desk' : 'the agent goes on' } : null,
                link: `${config.baseUrl}/tasks/${row.id}`, ...(computer ? { computer } : {}),
            });
        } catch (err) { /* the task's own timeline above is the source of truth */ }
        const out = await wireTask(row);
        if (computer) out.computer = { ...computer, driving: Boolean(now) };
        if (desk) out.desk = desk;
        res.json(out);
    }
    r.post('/tasks/:id/takeover', principal.requireCapability('actor.task.create'), async (req, res) => handoff(req, res, { take: true }));
    r.post('/tasks/:id/giveback', principal.requireCapability('actor.task.create'), async (req, res) => handoff(req, res, { take: false, note: req.body && typeof req.body.note === 'string' ? req.body.note : null }));
    r.post('/tasks/:id/desks/:desk/take-over', principal.requireCapability('actor.task.create'), async (req, res) => handoff(req, res, { take: true, deskId: String(req.params.desk || '') }));
    r.post('/tasks/:id/desks/:desk/hand-back', principal.requireCapability('actor.task.create'), async (req, res) => handoff(req, res, { take: false, deskId: String(req.params.desk || ''), note: req.body && typeof req.body.note === 'string' ? req.body.note : null }));

    // Take this page (plan 129, server/agents/hand-tab.js; off unless ACTOR_DESK_HAND_TAB=1): the page open on the
    // task's Link desk goes to its own person's browser, and the run is told to leave it to them.
    const tabOnce = handTab.createOnce();
    r.post('/tasks/:id/desks/:desk/take-page', principal.requireCapability('actor.task.create'), async (req, res) => {
        if (!handTab.enabled(config)) return problem(req, res, 404, 'actor.task.not_found', 'No such task.');
        const row = await load(req, res);
        if (!row) return;
        if (!pageTaker(req, row)) return problem(req, res, 404, 'actor.task.not_found', 'No such task.');
        const deskId = String(req.params.desk || '');
        // The task and its desk, asked again before each step that acts: the press may wait seconds on the machine.
        const deskNow = async () => {
            const fresh = await store.getTask(s, row.id);
            if (!fresh || !store.OPEN.includes(fresh.state)) return { status: 409, code: 'actor.task.ended', detail: 'This task has ended: its desk is gone.' };
            const target = await deskTarget(fresh);
            if (!target || target.id !== deskId) return { status: 404, code: 'actor.task.no_computer', detail: 'This task has no such desk.' };
            if (target.where !== 'link') return { status: 409, code: 'actor.task.no_page', detail: 'Only a desk on your own computer can hand you its page for now.' };
            return { target, fresh };
        };
        const send = (out) => out.status === 200 ? res.json(out.body) : problem(req, res, out.status, out.code, out.detail);
        const first = await deskNow();
        if (!first.target) return send(first);
        const page = await ctx.computers.browser(row.requester.slice(5), first.target.machine, { action: 'read', desk: first.target.desk }).catch(() => null);
        if (!page || page.error) return send({ status: 502, code: 'actor.task.page_unread', detail: 'Actor could not read the page on its desk, so nothing was handed to you.' });
        const address = handTab.pageAddress(page.url, row.id);
        if (address.why === 'none') return send({ status: 409, code: 'actor.task.no_page', detail: 'Its desk has no web page open.' });
        if (address.why) return send({ status: 409, code: 'actor.task.page_private', detail: 'This page\'s address holds a key or a code, so it stays on the desk. Take over the desk to use it.' });
        const title = typeof page.title === 'string' ? operator.maskDeep({ t: page.title }).t.slice(0, 200) : '';
        const out = await tabOnce(`${row.id}\n${address.url}`, async () => {
            const now = await deskNow();
            if (!now.target) return now;
            // The task's newest step before the run is told: a desk step after it means the agent was on the page again.
            const seq = Number(now.fresh.last_seq || 0);
            const told = await engine.steer(row.id, handTab.steerText(address.url)).catch(() => null);
            if (!told || !told.ok) return { status: 409, code: 'actor.task.not_told', detail: 'Actor could not be told right now, so the page stays with it. Try again in a moment.' };
            return { status: 200, seq, body: { handed: true, url: address.url, title } };
        }, {
            // A press again later gets the first answer only while the agent left the page alone since it was told (the
            // person may have let it go on there): otherwise the run is told again.
            stands: async (prev) => !handTab.actedSince(await store.eventsAfter(s, row.id, prev.seq)),
        });
        return send(out.status === 200 ? { ...out, body: { ...out.body, again: Boolean(out.again) } } : out);
    });

    // The Computer's newest frame, fetched from the session's own service (Run) as Actor, acting for the task's
    // person: the person's own token would have to cross an origin, and the picture is theirs. Owner/project only
    // (load()); a task with no Run session has no picture, and neither has anyone asking for another person's task.
    // A still is its task's person's, and nobody else's: a signed-out visitor and an app token get the same 404 as a
    // task that does not exist (never a 401 that would confirm one).
    r.get('/tasks/:id/still', stillPerson, principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const computer = await store.taskComputer(s, row);
        if (!computer || !computer.session_id) return problem(req, res, 404, 'actor.task.no_still', 'This task has no Computer picture.');
        if (!String(row.requester).startsWith('user:')) return problem(req, res, 404, 'actor.task.no_still', 'This task has no Computer picture.');
        const shot = await ctx.computers.still(row.requester.slice(5), computer.session_id);
        if (!shot || shot.error) return problem(req, res, shot && shot.status === 404 ? 404 : 502, (shot && shot.code) || 'actor.task.no_still', (shot && shot.error) || 'No picture.');
        // Only a picture: a broken or hostile upstream can never serve HTML from openvibe.actor.
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(shot.type)) return problem(req, res, 502, 'still.bad_type', 'The session sent something that is not an image.');
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Type', shot.type);
        res.set('Content-Length', String(shot.bytes.length));
        return res.status(200).end(shot.bytes);
    });

    // The task's trace (stage V2-10): the numbers and names of its model, tool, check and delegate calls, to its own
    // people. Another person gets the same 404 as a task that does not exist.
    r.get('/tasks/:id/trace', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const spans = await trace.spansFor(s, row.id);
        res.json({ task_id: row.id, spans, totals: trace.totals(spans) });
    });

    // A file or chart the task made (Actor v2, stage V2-4): the bytes are in Actor's own database, private to the
    // task's own people. The manifest of actor.task.read (Contracts 0.249.0) names this route, so it stays; the
    // person's own page opens the same bytes at /tasks/:id/files/:artifact, which is the link the task result and the
    // events carry. The parameter is called mediaId because the manifest says so; the id is an artifact id.
    r.get('/tasks/:id/artifacts/:mediaId', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const found = await findArtifact(s.db, row.id, req.params.mediaId);
        if (!found) return problem(req, res, 404, 'actor.artifact.not_found', 'No such file on this task.');
        return sendArtifact(res, found);
    });

    r.get('/tasks/:id/events', principal.requireCapability('actor.task.read'), limits.budget('actor.task.stream'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const after = Math.max(0, parseInt(req.get('last-event-id') || req.query.after, 10) || 0);
        await stream.serve(req, res, {
            taskId: row.id, after,
            // The answer as it is written (plan L55 C2), for a reader that asks: transient delta events.
            deltas: req.query.deltas === '1',
            readBacklog: () => store.eventsAfter(s, row.id, after),
            isEnded: async () => { const cur = await store.getTask(s, row.id); return !cur || !store.OPEN.includes(cur.state); },
        });
    });

    const agentRuns = require('../agent-ui/actor').createActorRuns({ s, fallback: require('../agent-ui/titles').createTitleFallback({ config, clean: require('../runtime/checkpoints').stripSecrets }) });
    r.get('/runs/:id', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), async (req, res) => {
        const match = /^(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:~([1-9][0-9]*))?$/.exec(req.params.id);
        const start = match && match[2] ? Number(match[2]) : null;
        if (match) req.params.id = match[1];
        const task = await load(req, res);
        if (!task) return;
        if (wantsAgentsRun(req)) {
            if (!req.principal || req.principal.kind !== 'user') return problem(req, res, 404, 'agents.run.not_found', 'No such run.');
            // A whole conversation (Network's frame asks for it): the first turn's id, the newest turn's state.
            if (req.query.conversation === '1') {
                const view = await runsApi.conversationView(s, task.id, req.principal.requester, s.now(), config.baseUrl, config);
                return view ? res.json(view) : problem(req, res, 404, 'agents.run.not_found', 'No such run.');
            }
            const run = await runsApi.loadRunRow(s, task.id, req.principal.requester);
            if (!run) return problem(req, res, 404, 'agents.run.not_found', 'No such run.');
            return res.json(await runsApi.viewOf(s, run, s.now()));
        }
        const row = await agentRuns.resolve(task, start);
        if (!row) return problem(req, res, 404, 'actor.task.not_found', 'No such run.');
        if (!(config.agentUiSetting ? config.agentUiSetting() : config.agentUi)) return problem(req, res, 404, 'actor.runs_disabled', 'Run streams are disabled.');
        res.json(await agentRuns.snapshot(row));
    });
    r.get('/runs/:id/events', principal.requireCapability('actor.task.read'), limits.budget('actor.task.stream'), async (req, res) => {
        const match = /^(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:~([1-9][0-9]*))?$/.exec(req.params.id);
        const start = match && match[2] ? Number(match[2]) : null;
        if (match) req.params.id = match[1];
        const task = await load(req, res);
        if (!task) return;
        const row = await agentRuns.resolve(task, start);
        if (!row) return problem(req, res, 404, 'actor.task.not_found', 'No such run.');
        if (!(config.agentUiSetting ? config.agentUiSetting() : config.agentUi)) return problem(req, res, 404, 'actor.runs_disabled', 'Run streams are disabled.');
        await agentRuns.stream(req, res, row);
    });

    r.post('/tasks/:id/cancel', principal.requireCapability('actor.task.create'), async (req, res) => {
        // The Action Center's Cancel comes from OpenVibe.Network acting for the person: the delegated case. Only
        // Network: any other first-party service acting for a person still cancels only the tasks it started itself
        // (owns(): the via check), so one service can never stop what another one asked for.
        const p = req.principal;
        const delegated = Boolean(p && p.kind === 'app' && p.via === 'service:network' && p.claims && String(p.requester || '').startsWith('user:'));
        const row = await load(req, res, { delegated });
        if (!row) return;
        const after = await engine.cancel(row.id, req.principal.requester);
        res.status(store.OPEN.includes(after.state) ? 202 : 200).json(await wireTask(after));
    });

    r.post('/tasks/:id/retry', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), async (req, res) => {
        const p = req.principal;
        const delegated = Boolean(p && p.kind === 'app' && p.via === 'service:network' && p.claims && String(p.requester || '').startsWith('user:'));
        const row = await load(req, res, { delegated });
        if (!row) return;
        if (!['failed', 'cancelled', 'succeeded'].includes(row.state)) return problem(req, res, 409, 'actor.task.not_retryable', 'This task has not stopped.');
        // A task is tried again once: the new task carries `retry:<this id>` as its idempotency key, so a second press, or
        // a repeat Network sends after a timeout, answers the first new task (200) and never starts or charges another.
        // It is shown only to a caller that may read it; one that may not hears it was already tried again.
        const retryKey = again.retryKey(row.id);
        const sendFirst = async (first) => {
            if (!(delegated ? first.requester === p.requester : owns(p, first))) return problem(req, res, 409, 'actor.task.retried', 'This task was already tried again.');
            res.set('Location', `/api/v1/tasks/${first.id}`);
            return res.status(200).json({ run: await wireTask(first) });
        };
        const tried = await store.byIdempotency(s, p.requester, retryKey);
        if (tried) return sendFirst(tried);
        // A task that stopped after an action that may or may not have happened (plan AW-06) is asked again only once the
        // person says they checked it, as the task page and Chat ask: a second payment or message is never one POST away.
        if (row.state === 'failed' && recoveryUnsure({ code: row.error_code, detail: row.error_detail }) && !(req.body && req.body.checked === true)) {
            return problem(req, res, 409, 'actor.task.check_first', 'This task stopped after an action that may or may not have happened. Check what it did on the task, then retry with "checked": true.');
        }
        const mode = req.body && req.body.mode || row.mode || 'balanced';
        if (!['cheapest', 'balanced', 'best', 'fastest', 'private'].includes(mode)) return problem(req, res, 422, 'actor.task.mode', 'Choose a task mode.');
        // A skill run's words are the skill's instructions as they were: they run again only while the catalogue
        // still offers that skill, at that version, to this person (the rule POST /runs keeps).
        const may = await skills.rerunnable(s, row, row.requester);
        if (!may.ok) return problem(req, res, 409, 'actor.skill.not_runnable', may.why);
        const out = await createTask({ s, config, engine, webhooks, principal: p, body: { task: row.task, mode, idempotency_key: retryKey }, personToken: watchToken(req) });
        // Two presses at once: the one that lost the race answers the task the other one started.
        if (out.status === 200 || out.code === 'actor.idempotency.conflict') {
            const first = await store.byIdempotency(s, p.requester, retryKey);
            if (first) return sendFirst(first);
        }
        if (out.code) return problem(req, res, out.status, out.code, out.detail);
        if (row.skill_slug) await s.db.query('UPDATE tasks SET skill_slug = $1, skill_name = $2, skill_subject_title = $3 WHERE id = $4', [row.skill_slug, row.skill_name, row.skill_subject_title, out.task.id]);
        res.set('Location', `/api/v1/tasks/${out.task.id}`);
        return res.status(201).json({ run: await wireTask(out.task) });
    });


    // ── The assignment tree (plan §12 A-2) ───────────────────
    // One record for all delegated work. Both routes are owner-only: another person's node is the same 404 as one
    // that does not exist. A cancel cascades down the tree and stops the tasks still running under it.
    r.get('/assignments/:id', principal.requireCapability('actor.assignment.read'), limits.reads('actor.assignment.read'), async (req, res) => {
        const p = req.principal;
        if (!p.requester || !p.requester.startsWith('user:')) return problem(req, res, 404, 'actor.assignment.not_found', 'No such assignment.');
        const out = await assignments.tree(s, p.requester, req.params.id);
        if (!out) return problem(req, res, 404, 'actor.assignment.not_found', 'No such assignment.');
        res.json(out);
    });
    r.post('/assignments/:id/cancel', principal.requireCapability('actor.assignment.cancel'), limits.budget('actor.assignment.cancel'), async (req, res) => {
        const p = req.principal;
        if (!p.requester || !p.requester.startsWith('user:')) return problem(req, res, 404, 'actor.assignment.not_found', 'No such assignment.');
        const out = await assignments.cancelTree(s, p.requester, req.params.id);
        if (!out) return problem(req, res, 404, 'actor.assignment.not_found', 'No such assignment.');
        const { task_ids: taskIds, ...result } = out;
        for (const taskId of taskIds) await engine.cancel(taskId, p.requester);
        res.json(result);
    });

    // ── An agent's live panel (plan HO9, actor.canvas@1) ─────
    // The person's own canvas for one conversation. Reading is actor.task.read; drawing or ticking is the person's
    // action in their thread, so it takes actor.task.create. Another person's canvas is the same 404 as one that does
    // not exist. A page may post a plain form (same-origin); JSON callers get JSON.
    const canvasWantsJson = (req) => String(req.get('accept') || '').includes('application/json') || String(req.get('content-type') || '').includes('application/json');
    // What your answers used (2026-11-17, the owner: "usage stats and tokens … cost"): today and the last ?days= (at most
    // 30, what Actor keeps), by how each was paid (OpenVibe's free AI, your key, your plan, your computer, credits) and by
    // model, with the free tier's daily limit. The Vibe session's usage sheet reads it.
    r.get('/me/usage', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), personOnly, async (req, res) => {
        const days = req.query.days == null ? store.RETENTION_DAYS : Number.parseInt(String(req.query.days), 10);
        if (!Number.isInteger(days) || days < 1 || days > store.RETENTION_DAYS) return problem(req, res, 400, 'actor.usage.invalid', `days must be 1 to ${store.RETENTION_DAYS}.`);
        const out = await store.usageOf(s, req.principal.requester, days);
        const tier = config.allowance || {};
        res.set('Cache-Control', 'private, no-store');
        res.json({ ...out, limit: { per_day_usd: Number(tier.perDayUsd) || null, tasks_per_day: Number(tier.tasksPerDay) || null } });
    });
    r.get('/me/canvases', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), personOnly, async (req, res) => {
        const requester = req.principal.requester;
        if (req.query.thread != null) {
            const thread = String(req.query.thread);
            if (!TASK_ID.test(thread)) return problem(req, res, 400, 'actor.canvas.invalid', 'thread must be a tsk_… conversation id.');
            const row = await canvases.forThread(s, thread);
            return res.json({ canvases: row && row.owner === requester ? [canvases.docOf(row)] : [] });
        }
        const rows = await canvases.list(s, requester);
        res.json({ canvases: rows.map(canvases.docOf) });
    });
    r.get('/me/canvases/:id', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), personOnly, async (req, res) => {
        const row = await canvases.get(s, req.principal.requester, req.params.id);
        if (!row) return problem(req, res, 404, 'actor.canvas.not_found', 'No such canvas.');
        res.json(canvases.docOf(row));
    });
    // A canvas never acts. "ask" is the button's label, posted as the person's own message: a normal turn from the
    // newest turn of the conversation, with the agent's level and approvals exactly as typing it would. "check" is
    // the person's own tick: the document's item flips, its version grows, and the next turn is told which item.
    r.post('/me/canvases/:id/events', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly,
        express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
            const wantsJson = canvasWantsJson(req);
            const row = await canvases.get(s, req.principal.requester, req.params.id);
            if (!row) return wantsJson ? problem(req, res, 404, 'actor.canvas.not_found', 'No such canvas.') : res.status(404).type('text/plain').send('No such canvas.');
            const body = req.body || {};
            const kind = String(body.kind || '');
            if (kind === 'ask') {
                const label = String(body.label == null ? '' : body.label).trim().slice(0, 2000);
                if (!label) return wantsJson ? problem(req, res, 422, 'actor.canvas.invalid', 'A button needs a label to send.') : res.status(422).type('text/plain').send('A button needs a label to send.');
                const latest = await canvases.latestForThread(s, row.thread);
                if (!latest) return wantsJson ? problem(req, res, 409, 'actor.canvas.invalid', 'That conversation is not here any more.') : res.status(409).type('text/plain').send('That conversation is not here any more.');
                if (store.OPEN.includes(latest.state) || latest.state === 'needs_you') {
                    return wantsJson ? problem(req, res, 409, 'actor.canvas.invalid', 'Actor is still working on the last message. Wait for it, or stop it.') : res.status(409).type('text/plain').send('Actor is still working on the last message.');
                }
                const out = await createTask({
                    s, config, engine, principal: { requester: req.principal.requester, project: null },
                    body: { task: label, mode: latest.mode }, parentId: latest.id,
                    personToken: watchToken(req), timezone: req.cookies && req.cookies.ov_tz ? String(req.cookies.ov_tz).slice(0, 64) : null,
                });
                if (out.code) {
                    if (!wantsJson) return res.status(out.status === 503 || out.status === 429 ? out.status : 422).type('text/plain').send(out.detail || 'That could not start.');
                    return problem(req, res, out.status === 503 || out.status === 429 ? out.status : 422, out.code, out.detail || 'That could not start.');
                }
                const made = await store.getTask(s, out.task.id);
                if (!wantsJson) return res.redirect(303, `/chat/${made.id}#t-${made.id}`);
                return res.status(201).json({ ok: true, task: { id: made.id, url: `/chat/${made.id}` } });
            }
            if (kind === 'check') {
                const done = body.done === true || body.done === 'true' || body.done === '1' || body.done === 'on';
                const out = await canvases.check(s, req.principal.requester, row.id, { blockId: body.block_id, itemId: body.item_id, done });
                if (out.error) {
                    return wantsJson ? problem(req, res, out.error.status || 422, 'actor.canvas.invalid', out.error.detail) : res.status(out.error.status || 422).type('text/plain').send(out.error.detail);
                }
                if (!wantsJson) return res.redirect(303, `/chat/${row.thread}`);
                return res.json({ ok: true, canvas: out.doc });
            }
            return wantsJson
                ? problem(req, res, 422, 'actor.canvas.invalid', 'kind must be "ask" (a button label) or "check" (block_id, item_id, done).')
                : res.status(422).type('text/plain').send('kind must be "ask" or "check".');
        });

    // ── Triggers made in a conversation (plan §12 A-4) ───────
    // The Watch subscription is the runner; these routes are the card's own moves. Everything is the person's:
    // another person's trigger is the same 404 as one that does not exist, and Watch receives their own token.
    r.get('/triggers', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), personOnly, async (req, res) => {
        res.json({ triggers: await triggers.list(triggerOwner(req)) });
    });
    r.get('/triggers/:id', principal.requireCapability('actor.task.read'), limits.reads('actor.task.read'), personOnly, async (req, res) => {
        const card = await triggers.get(triggerOwner(req), req.params.id, { token: watchToken(req), live: true });
        if (!card) return problem(req, res, 404, 'actor.trigger.not_found', 'No such trigger.');
        if (req.query.runs !== '1') return res.json({ trigger: card });
        const rows = await require('../triggers/store').runs(s, card.id, 20);
        res.json({ trigger: card, runs: rows.map((row) => ({ task_id: row.task_id, state: row.state, why: row.why || null,
            cost_usd: row.cost_usd == null ? null : Number(row.cost_usd), created_at: new Date(Number(row.created_at)).toISOString(),
            updated_at: new Date(Number(row.updated_at)).toISOString() })) });
    });
    r.post('/triggers', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly, async (req, res) => {
        const b = req.body || {};
        const turnTaskId = TASK_ID.test(String(b.turn_task_id || '')) ? b.turn_task_id : null;
        if (turnTaskId) {
            const turn = await store.getTask(s, turnTaskId);
            if (!turn || turn.requester !== req.principal.requester) return problem(req, res, 404, 'actor.task.not_found', 'That conversation is not yours.');
        }
        const out = await triggers.create({
            owner: triggerOwner(req), agentId: b.agent_id, task: b.task, kind: b.kind,
            cron: b.cron, timezone: b.timezone, event: b.event, goal: b.goal,
            mention: b.mention || (b.when && b.when.mention), words: b.words || (b.when && b.when.words),
            fires: b.fires, expiresAt: b.expires_at,
            level: 'ask', turnTaskId,
            personToken: watchToken(req),
            answerInChat: b.answer_in_chat !== false, notify: b.notify === true,
        });
        if (out.error) return triggerFail(req, res, out);
        res.status(201).json({ trigger: out.trigger });
    });
    r.patch('/triggers/:id', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly, async (req, res) => {
        const out = await triggers.edit(triggerOwner(req), req.params.id, req.body || {}, { token: watchToken(req) });
        if (out.error) return triggerFail(req, res, out);
        res.json({ trigger: out.trigger });
    });
    r.post('/triggers/:id/pause', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly, async (req, res) => {
        const out = await triggers.pause(triggerOwner(req), req.params.id, { token: watchToken(req) });
        if (out.error) return triggerFail(req, res, out);
        res.json({ trigger: out.trigger });
    });
    r.post('/triggers/:id/resume', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly, async (req, res) => {
        const out = await triggers.resume(triggerOwner(req), req.params.id, { token: watchToken(req) });
        if (out.error) return triggerFail(req, res, out);
        res.json({ trigger: out.trigger });
    });
    r.post('/triggers/:id/run', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly, async (req, res) => {
        const out = await triggers.runNow(triggerOwner(req), req.params.id);
        if (out.error) return triggerFail(req, res, out);
        res.status(201).json({ task: out.task, trigger: out.trigger });
    });
    r.delete('/triggers/:id', principal.requireCapability('actor.task.create'), limits.budget('actor.task.create'), personOnly, async (req, res) => {
        const undo = String(req.query.undo || '') === '1' || (req.body && req.body.undo === true);
        const confirm = String(req.query.confirm || '') === 'delete' || (req.body && req.body.confirm === 'delete');
        const out = undo
            ? await triggers.undo(triggerOwner(req), req.params.id, { token: watchToken(req) })
            : await triggers.remove(triggerOwner(req), req.params.id, { token: watchToken(req), confirm });
        if (out.error) return triggerFail(req, res, out);
        res.status(200).json(out);
    });

    return r;
}

module.exports = { createApi };
