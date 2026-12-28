'use strict';
/**
 * The released contracts (the pinned openvibe-contracts tag, 0.115.0 or later) describe what Actor does. The
 * released `actor` service manifest and its five capability manifests are checked against the code: the domain,
 * port, health and ready paths, the capabilities (routes in server/http/api.js and server/registry/resource-index.js, each
 * route guarded by the one capability it names), no events but the account ones (ADR-033), and the shapes Actor answers with (the contracts'
 * actor.agent-list-result@2, platform.placement-result@1 and platform.task@1).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const contracts = require('openvibe-contracts');
const configLib = require('../server/config');
const { boot, check, done } = require('./helpers/boot');

const CAPS = ['actor.task.create', 'actor.skill.run', 'actor.task.read', 'actor.task.list', 'actor.task.view_ticket', 'actor.agent.read', 'actor.resource.read', 'actor.resource.control', 'actor.agent.manage', 'actor.agent.run', 'actor.actions.read', 'actor.approval.decide', 'actor.a2a.task', 'actor.model.manage', 'actor.config.manage', 'actor.timeline.read', 'actor.assignment.read', 'actor.assignment.cancel'];
const INDEX_ROUTES = ['GET /api/v1/resources', 'GET /api/v1/resources/:ovrn'];
// Routes added after the pinned contracts release but covered by an existing grant (or public on purpose). The trace is
// the task's own read, so actor.task.read decides it exactly as it decides GET /api/v1/tasks/:id. The live-stats reads
// answer names and aggregate numbers only (never a person or a task), so they need no grant; a later release may add
// actor.stats.read.
const ROUTE_EXTENSIONS = new Map([
    ['GET /api/v1/runs', 'actor.task.list'],
    ['GET /api/v1/runs/:id', 'actor.task.read'],
    ['GET /api/v1/runs/:id/steps', 'actor.task.read'],
    ['GET /api/v1/runs/:id/events', 'actor.task.read'],
    // An approval answered in the conversation (2026-11-18: "approvals just built into the chat"): it starts or declines
    // the person's own work, as actor.task.create already grants.
    ['POST /api/v1/runs/:id/approvals/:approval', 'actor.task.create'],
    // Conversations through the run API (2026-11-15: "your Actor answers everywhere"): start one with words, send the
    // next message, stop it. They create work for the person's own Actor, as actor.task.create already grants.
    ['POST /api/v1/runs {text}', 'actor.task.create'],
    ['POST /api/v1/runs/:id/messages', 'actor.task.create'],
    ['POST /api/v1/runs/:id/stop', 'actor.task.create'],
    // Rename a conversation (plan §AD.8): the person's own conversation, the same grant as sending it a message.
    ['PATCH /api/v1/runs/:id', 'actor.task.create'],
    ['GET /api/v1/tasks/:id/trace', 'actor.task.read'],
    ['GET /api/v1/tasks/:id/atif', 'actor.task.read'],
    ['GET /api/v1/stats/tools', null],
    ['GET /api/v1/stats/models', null],
    // The Dock's answers on the agent (design 2026-11-07): the approvals proxy and the kill switch. They are the
    // person's own decisions on the agent, guarded by the capability that already covers them.
    ['GET /api/v1/agent/timeline/:id', 'actor.timeline.read'],
    ['POST /api/v1/agent/approvals/:product/:id/decide', 'actor.approval.decide'],
    ['POST /api/v1/agent/kill-switch', 'actor.resource.control'],
    // See it work (W1): the desk, its still, the person's control and the replay. They are read/create on the task
    // the person already holds; Contracts lists them after this stage (the same pattern as the trigger routes).
    ['GET /api/v1/tasks/:id/desks', 'actor.task.read'],
    ['GET /api/v1/tasks/:id/desk-still', 'actor.task.read'],
    ['POST /api/v1/tasks/:id/desks/:desk/input', 'actor.task.create'],
    ['POST /api/v1/tasks/:id/desks/:desk/take-over', 'actor.task.create'],
    ['POST /api/v1/tasks/:id/desks/:desk/hand-back', 'actor.task.create'],
    // Take this page (plan 129): the person moves the desk's page into their own browser; their own task, the same grant.
    ['POST /api/v1/tasks/:id/desks/:desk/take-page', 'actor.task.create'],
    ['GET /api/v1/tasks/:id/replay', 'actor.task.read'],
    ['GET /api/v1/tasks/:id/replay/trajectory.json', 'actor.task.read'],
    ['GET /api/v1/tasks/:id/replay/:seq/still', 'actor.task.read'],
    // Triggers made in a conversation (plan §12 A-4). The routes exist before Contracts lists actor.trigger.*; a
    // trigger is the person's own work record, so the task capabilities the person already holds guard it.
    ['GET /api/v1/triggers', 'actor.task.read'],
    ['GET /api/v1/triggers/:id', 'actor.task.read'],
    ['POST /api/v1/triggers', 'actor.task.create'],
    ['PATCH /api/v1/triggers/:id', 'actor.task.create'],
    ['POST /api/v1/triggers/:id/pause', 'actor.task.create'],
    ['POST /api/v1/triggers/:id/resume', 'actor.task.create'],
    ['POST /api/v1/triggers/:id/run', 'actor.task.create'],
    ['DELETE /api/v1/triggers/:id', 'actor.task.create'],
    // An agent's voice as a file (actor.voice@1): the person's own agent and the voice they import into a new
    // one. The routes exist before Contracts lists a voice capability; the agent capability they already hold
    // guards them.
    ['GET /api/v1/me/agents/:id/voice', 'actor.agent.manage'],
    ['POST /api/v1/me/agents/import', 'actor.agent.manage'],
    // The skills registry (plan HO2, ADR-058): the catalogue is public (a skill is a document anybody may read),
    // and the installs of one of the person's own agents are guarded by the agent capability they already hold.
    // What the person's answers used (2026-11-17): their own tasks' receipts summed, so the task read decides it.
    ['GET /api/v1/me/usage', 'actor.task.read'],
    ['GET /api/v1/skills', null],
    // The Experts' gallery (openvibe.expert, plan §D item 6; 2026-11-18): public, published blueprints are documents
    // anybody may read, as the skills catalogue is.
    ['GET /api/v1/gallery', null],
    ['GET /api/v1/gallery/:id', null],
    ['GET /api/v1/skills/:id', null],
    ['POST /api/v1/me/agents/:id/skills', 'actor.agent.manage'],
    ['DELETE /api/v1/me/agents/:id/skills/:listingId', 'actor.agent.manage'],
    // The agent sheet's Access (plan 57): take back one standing permission. The person's own agent, so the agent
    // capability they already hold guards it. (Editing and forgetting a note are the released memory routes.)
    ['DELETE /api/v1/me/agents/:id/access/:allowId', 'actor.agent.manage'],
    // HO12: the person's own device answer and Link heartbeat use the existing approval grant. Contracts 0.345.0
    // defines the answer shape; a later capability manifest can list these routes directly.
    ['POST /api/v1/me/devices/presence', 'actor.approval.decide'],
    ['GET /api/v1/me/approvals/:id', 'actor.approval.decide'],
    ['POST /api/v1/me/approvals/:id/photo', 'actor.approval.decide'],
    ['POST /api/v1/me/approvals/:id/answer', 'actor.approval.decide'],
    // Plan item 166: take back a one-time photo or location, under the same approval grant.
    ['POST /api/v1/me/approvals/:id/revoke', 'actor.approval.decide'],
    // An agent's soul (agents.soul@1, Contracts 0.424.0): the faces the menu's stack reads, a person's SOUL.md import
    // and a suggested change. The release ships the schema, not the routes; the agent capability already covers them.
    ['GET /api/v1/me/agents/faces', 'actor.agent.manage'],
    ['POST /api/v1/agents/:id/soul/import', 'actor.agent.manage'],
    ['POST /api/v1/agents/:id/soul/suggest', 'actor.agent.manage'],
    // Approved routines (plan item 310): the versions one of the person's agents replays on their Link, a run's
    // receipt and the person's repair. The person's own agent, so the agent capability they already hold guards them.
    ['POST /api/v1/me/agents/:id/routines', 'actor.agent.manage'],
    ['GET /api/v1/me/agents/:id/routines/:name', 'actor.agent.manage'],
    ['POST /api/v1/me/agents/:id/routines/:name/:version/approve', 'actor.agent.manage'],
    ['POST /api/v1/me/agents/:id/routines/:name/:version/receipt', 'actor.agent.manage'],
    ['POST /api/v1/me/agents/:id/routines/:name/:version/repair', 'actor.agent.manage'],
]);
const API_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'api.js'), 'utf8');
// The A2A surface (stage V2-11): POST /a2a/v1/tasks and GET /a2a/v1/tasks/:id, guarded by actor.a2a.task.
const A2A_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'a2a-pages.js'), 'utf8');
const INDEX_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'registry', 'resource-index.js'), 'utf8');
const CONTROL_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'registry', 'resource-control.js'), 'utf8');
const RUNS_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'runs-api.js'), 'utf8');

/** `METHOD /api/v1/path` for every API and resource index route, with its capability guard (null: public). */
function codeRoutes() {
    const out = new Map();
    for (const [source, prefix] of [[API_SRC, '/api/v1'], [INDEX_SRC, '/api/v1/resources'], [CONTROL_SRC, '/api/v1/resources'], [A2A_SRC, '']]) {
        for (const m of source.matchAll(/^\s*r\.(get|post|put|patch|delete)\('([^']+)'(.*)$/gm)) {
            const guard = m[3].match(/requireCapability\('([a-z0-9._]+)'\)/);
            const read = m[3].match(/limits\.reads\('([a-z0-9._]+)'\)/);
            out.set(`${m[1].toUpperCase()} ${prefix}${m[2] === '/' ? '' : m[2]}`, { guard: guard ? guard[1] : null, limit: read ? read[1] : null });
        }
    }
    // The runs router is mounted at /api/v1/runs (the one agent system's read-only shape).
    for (const m of RUNS_SRC.matchAll(/^\s*r\.(get|post|put|patch|delete)\('([^']+)'(.*)$/gm)) {
        const guard = m[3].match(/requireCapability\('([a-z0-9._]+)'\)/);
        const read = m[3].match(/limits\.reads\('([a-z0-9._]+)'\)/);
        // POST / starts a conversation ({ text }); a body with `skill` goes on to the catalogue's skill run, which keeps
        // POST /api/v1/runs and its own guard. The conversation start is listed as POST /api/v1/runs {text}.
        const key = `${m[1].toUpperCase()} /api/v1/runs${m[2] === '/' ? '' : m[2]}`;
        out.set(out.has(key) ? `${key} {text}` : key, { guard: guard ? guard[1] : null, limit: read ? read[1] : null });
    }
    return out;
}

(async () => {
    const manifest = contracts.services.get('actor');
    const routes = codeRoutes();

    await check('the actor service manifest is released as alpha, live, on openvibe.actor, with the contract range this pin satisfies', () => {
        assert.ok(manifest, 'no actor manifest in openvibe-contracts');
        assert.strictEqual(manifest.status, 'alpha');
        assert.deepStrictEqual(manifest.domains, ['openvibe.actor']);
        assert.strictEqual(manifest.publicOrigin, 'https://openvibe.actor');
        assert.strictEqual(manifest.exposure.state, 'live');
        assert.deepStrictEqual(manifest.namespacesOwned, ['actor.*']);
        const range = manifest.contractRanges['openvibe-contracts'];
        assert.ok(require('openvibe-sdk/core').satisfiesRange(require('openvibe-contracts/package.json').version, range), `pin ${require('openvibe-contracts/package.json').version} outside ${range}`);
        assert.strictEqual(manifest.site.icon, 'actor');
    });

    await check('port, internal origin, health and ready paths are the ones the code serves', async () => {
        const config = configLib.load({ NODE_ENV: 'test' });
        assert.strictEqual(config.port, 4950);
        assert.strictEqual(manifest.internalOrigin, `http://127.0.0.1:${config.port}`);
        assert.strictEqual(manifest.health, '/api/health');
        assert.strictEqual(manifest.ready, '/api/ready');
        assert.ok(/openvibe-actor\.service/.test(manifest.notes) && /Port 4950/.test(manifest.notes), 'the notes name the unit and the port');
        const t = await boot();
        try {
            assert.strictEqual((await t.get(manifest.health)).status, 200);
            assert.strictEqual((await t.get(manifest.ready)).status, 200);
            const rel = (await t.get('/release.json')).json();
            assert.strictEqual(rel.service, 'actor');
            assert.deepStrictEqual(contracts.validate('registry.release-manifest@1', rel).errors, []);
        } finally { await t.close(); }
    });

    await check('the manifest lists the capabilities Actor owns, and the code guards each', () => {
        assert.deepStrictEqual([...manifest.capabilities].sort(), [...CAPS].sort());
        for (const id of CAPS) {
            const c = contracts.capabilities.get(id);
            assert.ok(c, `${id} not released`);
            // actor.resource.read was planned in contracts 0.129.0 and is active from 0.130.0.
            if (id === 'actor.resource.read') assert.ok(['planned', 'active'].includes(c.status), id);
            else assert.strictEqual(c.status, 'active', id);
            assert.strictEqual(c.owner, 'actor', id);
        }
        const principalSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'principal.js'), 'utf8');
        const listed = principalSrc.match(/const CAPABILITIES = \[([^\]]+)\]/)[1].match(/'([a-z0-9._]+)'/g).map((s) => s.slice(1, -1));
        assert.deepStrictEqual([...listed].sort(), [...CAPS].sort(), 'principal.js accepts exactly Actor\'s capabilities');
        const appSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'app.js'), 'utf8');
        assert.match(appSrc, /app\.use\('\/api\/v1\/resources', resourceIndex\.router\(ctx\)\)/);
        assert.match(appSrc, /app\.use\('\/api\/v1\/resources', require\('\.\/registry\/resource-control'\)\.router\(ctx\)\)/);
    });

    await check('every capability is implemented by routes that exist, and every route is some capability\'s', () => {
        const declared = new Set();
        for (const id of CAPS) {
            if (id === 'actor.config.manage') continue;   // /internal/config, openvibe-shared/config's adminRoutes
            const impl = contracts.capabilities.get(id).implementedBy;
            // A planned resource capability lists no routes; an active one lists exactly the index's two.
            const expected = id === 'actor.resource.read' ? INDEX_ROUTES : impl;
            if (id === 'actor.resource.read') assert.ok(impl.length === 0 || JSON.stringify([...impl].sort()) === JSON.stringify(INDEX_ROUTES), `${id} implementedBy: ${impl}`);
            else assert.ok(impl && impl.length > 0, `${id} implementedBy is empty`);
            for (const r of expected) {
                declared.add(r);
                assert.ok(routes.has(r), `${id} says ${r}, but the code registers no such route`);
            }
        }
        for (const [r, guard] of ROUTE_EXTENSIONS) {
            assert.ok(routes.has(r), `${r} is registered`);
            assert.strictEqual(routes.get(r).guard, guard, `${r} is guarded by ${guard}`);
        }
        for (const r of routes.keys()) if (!ROUTE_EXTENSIONS.has(r)) assert.ok(declared.has(r), `the code registers ${r}, which no capability lists`);
    });

    await check('each guarded route requires the capability that lists it; the agent reads are public', () => {
        for (const id of CAPS) {
            if (id === 'actor.config.manage') continue;   // /internal/config is guarded by capabilityGuard, not a route in this map
            const implemented = id === 'actor.resource.read' ? INDEX_ROUTES : contracts.capabilities.get(id).implementedBy;
            for (const r of implemented) {
                const route = routes.get(r);
                if (id === 'actor.agent.read') {
                    assert.strictEqual(route.guard, null, `${r} must stay public`);
                    assert.strictEqual(contracts.capabilities.get(id).visibility, 'public');
                } else {
                    assert.strictEqual(route.guard, id, `${r} is guarded by ${route.guard}, not ${id}`);
                }
            }
        }
    });

    await check('events: the manifest registers the network agent namespace (agent.step.*: one producer for the family) and consumes the account events, chat messages and the steps of the agent itself', () => {
        // The manifest is the released one (OpenVibe.Contracts), so it grows as the one agent system adds events:
        // Actor publishes the three steps, and the network's agent namespace (agent.*, agents.*) carries the rest.
        const produced = [...manifest.eventsProduced].sort();
        for (const topic of ['agent.step.ended', 'agent.step.started', 'agent.step.updated']) assert.ok(produced.includes(topic), topic);
        for (const topic of produced) assert.match(topic, /^agents?\./, `${topic} is not in the network agent namespace`);
        assert.deepStrictEqual([...manifest.eventsConsumed].sort(), ['agent.step.ended', 'agent.step.started', 'agent.step.updated', 'chat.message.created', 'network.account.deleted', 'network.account.export_requested']);
        for (const id of CAPS) assert.deepStrictEqual(contracts.capabilities.get(id).events, [], id);
    });

    await check('what the API answers is what the contracts describe: agents, placement and task', async () => {
        const t = await boot();
        try {
            const kim = t.network.addUser('kim');
            const agents = await t.get('/api/v1/agents');
            assert.strictEqual(agents.status, 200);
            const listing = agents.json();
            assert.deepStrictEqual(contracts.validate('actor.agent-list-result@2', listing).errors, []);
            // Every @1 field keeps its place for this version, so an @1-shaped answer still validates as @1.
            assert.deepStrictEqual(contracts.validate('actor.agent-list-result@1', { agents: listing.agents }).errors, []);
            const routed = await t.get('/api/v1/route', { json: { task: 'Write a short poem about the sea', mode: 'cheapest' } });
            assert.strictEqual(routed.status, 200, routed.text);
            const body = routed.json();
            const { class: _cls, ...placement } = body;
            assert.deepStrictEqual(contracts.validate('platform.placement-result@1', placement).errors, [], 'the dry run is a placement result (plus its class)');
            const req = { task: 'Write a short poem about the sea' };
            assert.deepStrictEqual(contracts.validate('actor.task-create-request@1', req).errors, []);
            const made = await t.get('/api/v1/tasks', { as: kim, json: req, headers: { 'sec-fetch-site': 'same-origin' } });
            assert.strictEqual(made.status, 201, made.text);
            assert.deepStrictEqual(contracts.validate('platform.task@1', made.json()).errors, []);
            await t.waitFor(made.json().id);
        } finally { await t.close(); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
