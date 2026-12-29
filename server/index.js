'use strict';

/**
 * OpenVibe.Actor — process entry. `node server/index.js`
 * Listens on PORT (4950) behind nginx (deploy/).
 */
const { createApp } = require('./app');
const { gracefulStop } = require('openvibe-sdk/service');
const { startTelemetryRetention } = require('openvibe-sdk/telemetry');
const store = require('./tasks/store');

const PRUNE_EVERY_MS = 6 * 60 * 60_000;

/**
 * The process stop (openvibe-sdk/service): the HTTP drain runs, then running tasks are aborted and their rows left open
 * so the next boot can resume them from their last checkpoint (stage V2-9), the Events subscriptions stop, the JWKS
 * refresher stops and the store closes. Without ACTOR_CHECKPOINT_KEY the next boot marks the open rows interrupted,
 * exactly as before. Exported so a test can inject `exit` and `signals: false`. `extra` is what the product adds (the
 * Events subscriptions); a test that passes none keeps the skeleton's order.
 */
function createLifecycle({ server, ctx, exit, signals, timers = [], extra = [] }) {
    return gracefulStop({
        name: 'Actor', server, deadlineExitCode: 0, exit, signals, deadlineMs: 10_000,
        close: [() => { for (const t of timers) clearInterval(t); }, () => ctx.engine.stop(), () => ctx.webhooks.stop(), () => ctx.chatAsks.stop(), () => { if (ctx.vibeDelivery) ctx.vibeDelivery.stop(); }, () => ctx.keys.client.stop(), () => (ctx.aiMeter ? ctx.aiMeter.close() : null), async () => { clearInterval(ctx.telemetryTick); if (ctx.retention) await ctx.retention.stop(); if (ctx.telemetry) await ctx.telemetry.stop(); }, () => (ctx.analytics && ctx.analytics.stop ? ctx.analytics.stop() : null), () => ctx.s.close(), ...extra],
    });
}

async function start() {
    const { app, ctx } = await createApp();
    const { config } = ctx;
    // A task a stopped process left open is resumed from its last checkpoint when it has one (stage V2-9); a task
    // with no checkpoint, or past the resume cap, is recorded as interrupted, never re-run from the beginning. Without
    // ACTOR_CHECKPOINT_KEY this is the old behaviour: every open task is marked interrupted.
    const boot = await ctx.engine.resumeInterrupted();
    if (boot.resumed.length) console.warn(`[Actor] ${boot.resumed.length} task(s) resumed from a checkpoint after a restart`);
    if (boot.requeued.length) console.warn(`[Actor] ${boot.requeued.length} queued task(s) started again after a restart`);
    if (boot.failed.length) console.warn(`[Actor] ${boot.failed.length} task(s) interrupted by the last stop were marked failed`);
    await ctx.webhooks.recover();
    ctx.webhooks.start();
    // Replies to "@actor …" in chat (chat/asks.js), posted once their task has ended.
    ctx.chatAsks.start();
    // Personal agents' runs into their owners' Vibe chats (agents/vibe-deliver.js).
    ctx.vibeDelivery.start();

    // Socket activation (2026-10-31): systemd's .socket unit holds the listener across restarts, so a deploy
    // queues requests in the kernel instead of answering 502. Without the socket unit, the usual listen.
    const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
    const server = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), () => {
        const available = require('./agents/catalog').list(config).filter((a) => a.available).map((a) => a.id);
        console.log(`[Actor] ${config.nodeEnv} on http://${config.host}:${config.port}, public ${config.baseUrl} (db ${ctx.s.db.store}); agents available: ${available.join(', ') || 'none'}`);
    });
    server.keepAliveTimeout = 65_000;
    // telemetry_samples rows older than 14 days go: a minute after start, then daily (openvibe-sdk/telemetry).
    ctx.retention = startTelemetryRetention({ db: ctx.s.db, log: ctx.log || console, olderThanDays: 14 });
    // The request collector aggregates in memory and has no timer of its own (openvibe-sdk 0.46 createHttpTelemetry):
    // this tick writes each minute's samples; the stop clears it and flushes once more.
    ctx.telemetryTick = setInterval(() => { ctx.telemetry.flush().catch(() => {}); }, 60_000);
    ctx.telemetryTick.unref();
    // The Network's signing keys, for its tokens: a self-hosted Actor takes none.
    if (!config.selfHosted.on) ctx.keys.client.start();
    // Tasks older than the retention window (tasks/store.js RETENTION_DAYS) go, with their events.
    const prune = setInterval(() => { store.prune(ctx.s).catch((err) => console.warn('[Actor] prune failed:', err && err.message)); }, PRUNE_EVERY_MS);
    prune.unref();
    const agentTick = setInterval(() => { require('./agents/personal').tick(ctx).catch((err) => console.warn('[Actor] agent tick failed:', err && err.message)); }, 60_000);
    agentTick.unref();

    // Subscribe to the two ADR-033 topics at OpenVibe.Events (idempotent; off without ACTOR_EVENTS_URL and
    // ACTOR_EVENTS_SECRET). The consumer itself is mounted in server/app.js.
    const subscriptions = require('./events-consumer').startSubscriptions({ config, port: config.port, secret: config.events.secrets[0] || '',
        topics: [...(config.chat.asks ? ['chat.message.created'] : []), ...(ctx.fabric.enabled ? require('./fabric/sources').TOPICS : [])] });
    const extra = [() => { if (subscriptions) subscriptions.stop(); }, ctx.engine.startReportJobs()];
    if (ctx.fabric.enabled && !config.drill) {
        extra.push(require('./utils/jobs').every('actor-fabric-time', 1000, () => ctx.fabric.tick(), { initialDelayMs: 1000, log: console }));
        // The work the Sources create is claimed and performed here; launch/input submit a task and return at once.
        extra.push(require('./utils/jobs').every('actor-fabric-work', 2000, () => ctx.fabricAdapters.drainAll(), { initialDelayMs: 1500, log: console }));
        // The Feed Source reads the public Feed once a minute, and only when an owner turned a Feed Source on.
        extra.push(require('./utils/jobs').every('actor-fabric-feed', 60_000, () => ctx.fabric.pullFeed(), { initialDelayMs: 30_000, log: console }));
    }
    const dayJobs = ctx.day.startJobs();
    extra.push(() => { for (const stop of dayJobs) stop(); });
    // The waits (plan A2): the deadline loop fires the waits whose time is up, and the sweep reads the topics
    // with open waits from their cursor (the recovery path when a delivery was missed). Both are background
    // loops, so both are off in a drill (ACTOR_DRILL=1).
    if (!config.drill && ctx.waits) {
        const jobs = require('./utils/jobs');
        ctx.waitJobs = [
            jobs.every('actor-wait-deadlines', 30_000, () => ctx.waits.runDeadlines(), { initialDelayMs: 15_000, log: console }),
            jobs.every('actor-wait-sweep', 60_000, () => ctx.waits.sweep(), { initialDelayMs: 30_000, log: console }),
        ];
        extra.push(() => { for (const stop of ctx.waitJobs) stop(); });
    }
    // The night's tidy (HO5): a due-based job, one row per person who turned it on. The tick only looks for rows
    // whose next_due_at has come; nothing runs for a person who did not ask for it. The job decides for itself whether
    // it runs: off in a drill (ACTOR_DRILL=1) and in a test, like the other boot jobs.
    const tidy = require('./memory/tidy');
    ctx.memoryJobs = tidy.startJobs(ctx, { log: console });
    if (ctx.memoryJobs.length) extra.push(() => { for (const stop of ctx.memoryJobs) stop(); });
    // The curator of the skills registry (plan HO2): it asks at night what is DUE — a listing nobody has loaded for
    // 30 days goes stale, for 90 days it is archived, and a stale or archived listing is not offered any more. It is
    // a background loop, so it is off in a drill (ACTOR_DRILL=1) and in a test (the tests boot the app, not the
    // process).
    if (!config.drill) {
        const jobs = require('./utils/jobs');
        ctx.skillJobs = [
            jobs.every('actor-skill-curator', 24 * 3600_000, () => require('./skills/curator').run(ctx.s, { log: console }), { initialDelayMs: 60_000, log: console }),
            // OpenVibe's own Experts checked on their own examples (plan §AD.28 item 9): a new version is checked once,
            // a few at a time, only where the Decisions API is configured. About a cent an Expert.
            jobs.every('actor-expert-checks', 6 * 3600_000, () => require('./agents/expert-checks').run(ctx.s, { models: ctx.models, log: console }), { initialDelayMs: 120_000, log: console }),
        ];
        extra.push(() => { for (const stop of ctx.skillJobs) stop(); });
    }
    createLifecycle({ server, ctx, timers: [prune, agentTick], extra });
    return { server, ctx };
}

if (require.main === module) {
    start().catch((err) => { console.error('[Actor] failed to start:', err); process.exit(1); });
}

module.exports = { start, createLifecycle };
