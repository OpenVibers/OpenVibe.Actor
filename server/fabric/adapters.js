'use strict';

/**
 * The fabric's executor and model adapters (S4, plan W2/W3).
 *
 * The fabric stores work and never calls a model or a network port itself. This module performs that work through the
 * ports Actor already has:
 *
 *   route    deterministic: an explicit human ask becomes one Ticket (no model call)
 *   assess   one cheap model call on Actor's model layer, shaped into agent.decision@1; no answer is invented
 *   launch   the Ticket's mandate is assigned to the owner's agent and run on Actor's one runtime (personal.run)
 *   input    a follow-up becomes one more run of the same agent, as a child of the Ticket's task
 *   reply    the worker's answer goes back to the Source thread (Chat; Mail when the original letter is known)
 *   end      the Ticket ended; there is nothing left to deliver
 *
 * The task engine calls onTaskState when a run ends, and that turns the run's outcome into an agent.report@1 report on
 * the Ticket (ready, failed or dropped). This is behind ACTOR_WORK_FABRIC, which is off by default; no adapter starts
 * unless the owner switch is on.
 */
const contracts = require('openvibe-contracts');
const { createHash } = require('node:crypto');
const contacts = require('../agents/contacts');
const personal = require('../agents/personal');

const ROUTER_HANDLERS = ['route', 'assess', 'launch', 'input', 'end', 'reply'];
const ASSESS_SYSTEM = `You assess one incoming message for an agent's work rules. Return one JSON object and nothing else.

You are the gate's assessment step, not the worker. Do not answer the message and do not invent work. Decide only
whether this message asks the agent to implement work under one of its enabled rules.
- "accept" only when the message asks for implementation, the target is specified by the message or an existing
  standard the message names, no design decision is required, and at least one enabled rule matches.
- "ignore" otherwise.
- "unavailable" only when the message cannot be read.

Every enabled rule must appear exactly once in rule_assessments. Quote evidence verbatim from the trigger text; a
quote that is not in the text invalidates the assessment. Return:
{"decision":"accept|ignore|unavailable","scope":"one short sentence naming the work","direction":{"implementation_requested":true|false,"target_basis":"specified|existing-standard|undetermined","requires_design_decision":true|false,"evidence":[{"trigger_id":"...","quote":"..."}]},"rule_assessments":[{"rule_id":"...","matched":true|false,"reason":"one short sentence"}]}`;

const clip = (value, n) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, n);
const stripFences = (text) => String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

/** The trigger text a run starts from, with the pointer rather than a pasted page (plan W6.7). */
function inputFor(trigger, ticket, recoveryNote = null) {
    const who = trigger.actor && trigger.actor.kind === 'person' ? 'A person' : trigger.actor && trigger.actor.kind === 'bot' ? 'A bot' : 'A system';
    const scope = clip(ticket && ticket.mandate && ticket.mandate.scope, 400);
    const budget = ticket && ticket.mandate && ticket.mandate.budget ? ticket.mandate.budget : {};
    return [
        `${who} asked through ${trigger.source} (${trigger.source_scope}):`,
        clip(trigger.text, 4000),
        trigger.read_pointer ? `Original: ${trigger.read_pointer}` : '',
        scope ? `The mandate covers: ${scope}` : '',
        recoveryNote ? `Recovery after an earlier run: ${clip(recoveryNote, 300)}` : '',
        `Budget for this work: ${Number(budget.usd) || 0} USD, ${Number(budget.tokens) || 0} tokens, ${Number(budget.wall_minutes) || 0} wall minutes. Stay inside it.`,
    ].filter(Boolean).join('\n');
}

/** One report for the Ticket, from the run's own row. The six states are agent.report@1's. */
function reportFor(row, ticket) {
    const ready = row.state === 'succeeded';
    const dropped = row.state === 'cancelled';
    let summary = '';
    if (ready) {
        let result = row.result;
        if (typeof result === 'string') { try { result = JSON.parse(result); } catch { /* plain text */ } }
        summary = clip(result && typeof result === 'object' ? (result.answer || result.text || JSON.stringify(result)) : result, 600);
        if (!summary) summary = 'The job finished.';
    } else if (dropped) summary = 'The job was stopped before it finished.';
    else summary = clip(row.error_detail || row.error_code || 'The job failed.', 600);
    const report = {
        ticket_id: ticket.id,
        assignment_id: row.assignment_id || row.id,
        state: ready ? 'ready' : dropped ? 'dropped' : 'failed',
        summary,
        pr: null,
        tests_run: [],
        risks: ready ? [] : [summary],
    };
    contracts.assertValid('agent.report@1', report);
    return report;
}

function createFabricAdapters({ s, config, fabric, models, ctx: taskCtx = null, log = console, agentFor = null, runAgent = null, chat = null, mail = null }) {
    const getAgent = agentFor || ((owner, id) => contacts.get(s, owner, id));
    const ctx = taskCtx || { s, config, engine: null, webhooks: null };
    const run = runAgent || ((runCtx, agent, input, options) => personal.run(runCtx, agent, input, options));

    /** The owner's agent, or null when the row vanished. A Ticket for a missing agent fails visibly, never retries. */
    async function agentOf(owner, id) {
        const agent = await getAgent(owner, id);
        if (!agent) { const err = new Error('The agent this Ticket belongs to is gone'); err.permanent = true; throw err; }
        return agent;
    }

    async function snapshot(owner, agent) { return (await fabric.snapshot(owner, agent)).state; }

    function sourceOf(state, id) { return state.sources[id] || null; }

    /** The executor port: one run of the owner's agent for the Ticket, its task id bound to the Ticket. */
    async function assign(owner, agentId, ticket, trigger, parentId = null, workKey = null, recoveryNote = null) {
        // A lease can expire after the task committed but before its work item settled. Replaying the
        // same stored work must recover that task, including after a process restart.
        const idempotencyKey = workKey ? `fabric:${createHash('sha256').update(`${agentId}\0${workKey}`).digest('hex')}` : null;
        const existing = async () => idempotencyKey ? s.db.maybe(`SELECT t.* FROM tasks t JOIN actor_fabric_tasks ft ON ft.task_id = t.id
            WHERE t.requester = $1 AND t.idem_key = $2 AND ft.agent_id = $3 AND ft.ticket_id = $4`, [owner, idempotencyKey, agentId, ticket.id]) : null;
        const bind = async (task) => {
            await fabric.command(owner, agentId, 'bind', { ticket_id: ticket.id, task_id: task.id })
                .catch((err) => log.warn && log.warn('[Actor] fabric bind:', ticket.id, (err && err.message) || err));
            return task;
        };
        const prior = await existing();
        if (prior) return bind(prior);
        const agent = await agentOf(owner, agentId);
        const budgetUsd = ticket.mandate && ticket.mandate.budget ? Number(ticket.mandate.budget.usd) : null;
        if (budgetUsd != null && budgetUsd <= 0) {
            throw Object.assign(new Error('The mandate has a zero budget, so nothing was run.'), { permanent: true });
        }
        let out;
        try { out = await run(ctx, agent, inputFor(trigger, ticket, recoveryNote), {
            budgetUsd,
            idempotencyKey,
            origin: trigger.actor && trigger.actor.kind === 'person' ? 'person' : 'routine',
            assignmentLevel: 'ask',
            parentId,
            // The binding commits with the task's own insert, so a run can never end without a report target.
            afterInsert: async (task) => {
                await s.db.query(`INSERT INTO actor_fabric_tasks (task_id, agent_id, owner, ticket_id, created_at, trigger_ids)
                    VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (task_id) DO NOTHING`, [task.id, agentId, owner, ticket.id, s.iso(), [trigger.id]]);
            },
        }); } catch (err) {
            // A concurrent worker may have committed this key while this worker still had a lease.
            const committed = await existing();
            if (committed) return bind(committed);
            throw err;
        }
        if ((!out || ![200, 201].includes(out.status) || !out.task) && !(await existing())) {
            const why = out && (out.detail || out.code) ? `${out.code || 'actor.fabric.assign'}: ${out.detail}` : 'The agent could not start';
            throw Object.assign(new Error(why), { permanent: true });
        }
        return bind(out.task || await existing());
    }

    /** A permanent assignment failure is a failed report, not an endless retry. */
    async function reportFailure(owner, agentId, payload, reason) {
        const ticket = payload.ticket || (payload.ticket_id && (await snapshot(owner, agentId)).tickets[payload.ticket_id]);
        if (!ticket) return;
        const report = {
            ticket_id: ticket.id, assignment_id: ticket.id, state: 'failed',
            summary: clip(reason || 'The agent could not start.', 600), pr: null, tests_run: [],
            risks: [clip(reason || 'The agent could not start.', 300)],
        };
        contracts.assertValid('agent.report@1', report);
        await fabric.command(owner, agentId, 'report', { ticket_id: ticket.id, report, end: true });
    }

    const handlers = (owner, agentId) => ({
        async route(payload) {
            const evaluation = payload.evaluation;
            const trigger = (payload.triggers || []).find((t) => t.id === evaluation.primary);
            if (!trigger) throw new Error('The evaluation has no primary trigger');
            await fabric.command(owner, agentId, 'decide', { evaluation: evaluation.id, decision: 'accept', scope: clip(trigger.text, 400) });
        },

        async assess(payload) {
            const evaluation = payload.evaluation;
            const triggers = payload.triggers || [];
            const rules = ((payload.policy && payload.policy.rules) || []).filter((r) => r.enabled);
            if (!rules.length) {
                await fabric.command(owner, agentId, 'decide', { evaluation: evaluation.id, decision: 'ignore', reason: 'No enabled rule to assess against.' });
                return;
            }
            if (!models || typeof models.chat !== 'function') {
                await fabric.command(owner, agentId, 'decide', { evaluation: evaluation.id, decision: 'unavailable', reason: 'Actor has no model configured to assess this work.' });
                return;
            }
            const prompt = [
                'Enabled rules:',
                ...rules.map((r) => `- ${r.id}: ${clip(r.instruction, 1000)}`),
                '',
                'Messages:',
                ...triggers.map((t) => `- trigger_id ${t.id} (${t.addresses_agent || 'none'}, ${t.actor && t.actor.kind}): ${clip(t.text, 4000)}`),
            ].join('\n');
            let assessment;
            try {
                const r = await models.chat({ tier: 'check', json: true, maxTokens: 1200, messages: [{ role: 'system', content: ASSESS_SYSTEM }, { role: 'user', content: prompt }] });
                assessment = JSON.parse(stripFences(r && r.text));
            } catch (err) {
                log.warn && log.warn('[Actor] fabric assessment unavailable:', (err && err.message) || err);
                await fabric.command(owner, agentId, 'decide', { evaluation: evaluation.id, decision: 'unavailable', reason: 'The assessment model could not return a usable answer, so nothing ran.' });
                return;
            }
            try {
                await fabric.command(owner, agentId, 'decide', { evaluation: evaluation.id, decision: assessment.decision, scope: assessment.scope, assessment });
            } catch (err) {
                // The engine validates evidence quotes and one assessment per enabled rule. A malformed answer is the
                // assessor's failure, not the worker's: record it as unavailable rather than retrying forever.
                log.warn && log.warn('[Actor] fabric assessment refused:', (err && err.message) || err);
                await fabric.command(owner, agentId, 'decide', { evaluation: evaluation.id, decision: 'unavailable', reason: 'The assessment did not pass the gate, so nothing ran.' });
            }
        },

        async launch(payload, { idempotency_key: workKey } = {}) {
            const ticket = payload.ticket;
            const state = await snapshot(owner, agentId);
            const trigger = state.triggers[ticket.trigger_id];
            if (!trigger) throw new Error('The Ticket has no originating Trigger');
            try { await assign(owner, agentId, ticket, trigger, null, workKey, payload.recovery); }
            catch (err) { await reportFailure(owner, agentId, { ticket }, (err && err.message) || String(err)); }
        },

        async input(payload, { idempotency_key: workKey } = {}) {
            if (payload.context_only) return;
            const state = await snapshot(owner, agentId);
            const ticket = state.tickets[payload.ticket_id];
            const trigger = payload.trigger;
            if (!ticket || !trigger) return;
            const meta = state.meta[ticket.id] || {};
            const parentId = meta.task_id || null;
            try { await assign(owner, agentId, ticket, trigger, parentId, workKey); }
            catch (err) { await reportFailure(owner, agentId, { ticket }, (err && err.message) || String(err)); }
        },

        async end() { /* the Ticket ended; its task needs no further message */ },

        async reply(payload, { idempotency_key: workKey } = {}) {
            const state = await snapshot(owner, agentId);
            const source = sourceOf(state, payload.source);
            if (!source) return;
            if (source.kind === 'chat' && chat) {
                // Chat's channel id is a number on its API; the scope carries it as text after 'channel:'.
                const channelId = /^channel:/.test(payload.source_scope || '') ? Number(String(payload.source_scope).slice(8)) : null;
                const room = payload.source_scope === 'global' ? { type: 'global' }
                    : channelId != null && Number.isInteger(channelId) && channelId > 0 ? { type: 'channel', channel_user_id: channelId }
                        : null;
                if (!room) return;
                // The stable key is the drained work's own key (the handler's idempotency_key), so every
                // retry of this reply posts under the same key and Chat dedups it. Chat dedups service-wide
                // per (caller, key), and a fabric's ticket ids mean nothing outside it — so the key Chat
                // sees is scoped to this owner and agent, as a digest: same retries, no collisions with
                // another fabric's identical ticket/key, and always inside Chat's key pattern and length
                // whatever characters the work's own key carries.
                const stableKey = workKey || payload.key || '';
                const chatKey = `actor:${createHash('sha256').update(`${owner}\0${agentId}\0${stableKey}`).digest('hex').slice(0, 48)}`;
                const out = await chat.post({ key: chatKey, room, text: payload.text });
                if (!out || !out.ok) throw refusal(out, 'Chat did not accept the reply', 'chat');
                return;
            }
            if (source.kind === 'mail' && mail) {
                const ticket = (await snapshot(owner, agentId)).tickets[payload.ticket_id];
                const trigger = ticket && (await snapshot(owner, agentId)).triggers[ticket.trigger_id];
                const pointer = trigger && trigger.read_pointer;
                const messageId = pointer ? decodeURIComponent(String(pointer).split('/').pop()) : null;
                if (!messageId || messageId === 'undefined') return;
                // Mail's path segment is the configured inbox's agent slug (source.mail_agent, the slug
                // its letters arrive under), not this fabric agent's id.
                if (!source.mail_agent) return;
                const peer = trigger && trigger.actor && trigger.actor.id ? String(trigger.actor.id) : null;
                if (!peer) { const err = new Error('Mail reply without its recipient'); err.permanent = true; throw err; }
                const inboxId = /^inbox:/.test(payload.source_scope || '') ? String(payload.source_scope).slice(6) : null;
                // The existing per-reply owner approval (mail/service.js) gates every reply to anyone
                // but the owner's own addresses — first attempt and retries alike: the gate answers
                // 'awaiting' and owns the send once the person approves; this path never sends direct.
                const gate = taskCtx && taskCtx.agentMail && typeof taskCtx.agentMail.fabricReply === 'function' ? taskCtx.agentMail : null;
                if (gate) {
                    const res = await gate.fabricReply({ owner, agentId, agentName: source.mail_agent, peer, messageId, inboxId, subject: (trigger && trigger.subject) || null, text: payload.text });
                    if (res && (res.sent || res.awaiting)) return;
                    throw refusal(res && res.out, 'Mail did not accept the reply', 'mail');
                }
                // Without the gate (an older wiring): only the owner's own addresses may be answered
                // directly. Anyone else needs the person's approval this path cannot take, so it
                // fails closed instead of sending unapproved mail.
                const { isOwnAddress } = require('../mail/service');
                if (!isOwnAddress(peer, config)) { const err = new Error('Mail reply needs the owner approval gate'); err.permanent = true; throw err; }
                const out = await mail.reply({ person: String(owner).replace(/^user:/, ''), agentId: source.mail_agent, messageId, body: payload.text });
                if (!out || !out.ok) throw refusal(out, 'Mail did not accept the reply', 'mail');
            }
        },
    });

    // A delivery refusal Chat/Mail actually answered with a 4xx (not 408/429) will never be taken:
    // permanent. No answer, 408, 429 and 5xx are transient and ride the retry schedule on the
    // work's stable key (Chat dedups on it; Mail has no server dedup, so the attempt cap bounds it).
    // Two Mail answers prove nothing permanent on their own: outbound-closed (409,
    // mail.outbound_closed) means wait, and a 404 is Mail's lookup failure — the inbox or letter
    // was not found there this time, which a retry under the cap may yet resolve.
    function refusal(out, fallback, kind) {
        if (!out) return new Error(fallback);
        const err = new Error(out.error || out.code || fallback);
        const st = Number(out.status) || 0;
        if (out.code === 'mail.outbound_closed') return err;
        if (kind === 'mail' && st === 404) return err;
        if (st === 0 || st === 408 || st === 429 || st >= 500) return err;
        err.permanent = true;
        return err;
    }

    /** One pump: claim and perform work for one agent until its queue is empty or the budget is used. */
    async function pump(owner, agentId, limit = 10) {
        const h = handlers(owner, agentId);
        for (let i = 0; i < limit; i++) {
            const did = await fabric.drain(owner, agentId, h).catch((err) => { log.warn && log.warn('[Actor] fabric work failed:', agentId, (err && err.message) || err); return true; });
            if (!did) return i;
        }
        return limit;
    }

    /** Drain every fabric that has work. The index job calls this every couple of seconds while the switch is on. */
    async function drainAll(limit = 20) {
        if (!fabric.enabled) return 0;
        const rows = await s.db.many('SELECT agent_id, owner FROM actor_work_fabric ORDER BY updated_at, agent_id');
        let done = 0;
        for (const row of rows) {
            if (done >= limit) break;
            done += await pump(row.owner, row.agent_id, limit - done);
        }
        return done;
    }

    /**
     * A task run ended: put its outcome on the Ticket as an agent.report@1 report and end the Ticket. The row's own
     * via/requester name the fabric and owner; a task from anywhere else is ignored.
     */
    async function onTaskState(row) {
        if (!fabric.enabled || !row || !['succeeded', 'failed', 'cancelled'].includes(row.state)) return;
        const via = String(row.via || '');
        if (!/^agent:agt_/.test(via)) return;
        let agentId = via.slice(6), owner = row.requester, ticketId = null;
        const link = await s.db.maybe('SELECT agent_id, owner, ticket_id, trigger_ids FROM actor_fabric_tasks WHERE task_id = $1', [row.id]);
        if (link) { agentId = link.agent_id; owner = link.owner; ticketId = link.ticket_id; }
        const found = await s.db.maybe('SELECT state FROM actor_work_fabric WHERE agent_id = $1 AND owner = $2', [agentId, owner]);
        if (!found) return;
        const state = found.state;
        // Older runs (before the binding table) are found by the Ticket's own task list.
        ticketId ||= Object.keys(state.tickets).find((id) => {
            const meta = state.meta[id] || {};
            return meta.task_id === row.id || (Array.isArray(meta.tasks) && meta.tasks.includes(row.id));
        });
        if (!ticketId) return;
        const ticket = state.tickets[ticketId];
        if (ticket.state !== 'open') return;
        const report = reportFor(row, ticket);
        const owned = new Set((state.meta[ticketId] && state.meta[ticketId].owned) || []);
        const readTriggerIds = row.state === 'succeeded'
            ? (Array.isArray(link && link.trigger_ids) ? link.trigger_ids : []).filter(id => owned.has(id))
            : [];
        await fabric.command(owner, agentId, 'report', { ticket_id: ticketId, report, end: true, spent_usd: Number(row.cost_usd) || 0, task_id: row.id, read_trigger_ids: readTriggerIds });
        // One confirmation to the person on the Source thread, not a stream of progress.
        const source = state.sources[ticket.mandate.actor.source];
        if (source) {
            const text = report.state === 'ready'
                ? `${clip(report.summary, 500)}`
                : `I stopped: ${clip(report.summary, 500)}`;
            await fabric.command(owner, agentId, 'reply', {
                ticket_id: ticketId, conversation: ticket.mandate.source_scope,
                source: ticket.mandate.actor.source, key: `report:${row.id}`, text,
            }).catch((err) => log.warn && log.warn('[Actor] fabric report reply not queued:', (err && err.message) || err));
        }
    }

    return { handlers, assign, drainAll, pump, onTaskState, ROUTER_HANDLERS };
}

module.exports = { createFabricAdapters, inputFor, reportFor, ASSESS_SYSTEM, ROUTER_HANDLERS };
