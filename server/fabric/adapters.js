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
const { standing } = require('./policy');

// A task row in one of these states spends nothing more.
const FINISHED = ['succeeded', 'failed', 'cancelled'];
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

/** Message discipline (plan W10, item 83): a hard cap on every outgoing fabric reply, enforced at the one
 *  transport exit (handlers.reply) so Chat and Mail inherit it alike. The word cap alone is not enough: the
 *  receivers reject by characters (chat.send-request@1 message ≤ 2000; mail.agent-reply-request@1 body ≤ 10000),
 *  and a whitespace word count never sees CJK text. So each transport also gets its character cap. Over-cap text
 *  is cut with an attached ellipsis; under-cap text is untouched (formatting preserved). */
const REPLY_MAX_WORDS = 500;
const CHAT_REPLY_MAX_CHARS = 2000;
const MAIL_REPLY_MAX_CHARS = 10000;
function capReplyWords(text, maxWords = REPLY_MAX_WORDS) {
    const cap = Number.isSafeInteger(maxWords) && maxWords > 0 ? maxWords : REPLY_MAX_WORDS;
    const words = String(text == null ? '' : text).trim().split(/\s+/).filter(Boolean);
    if (words.length <= cap) return String(text == null ? '' : text);
    return `${words.slice(0, cap).join(' ')}…`;
}
const GRAPHEMES = new Intl.Segmenter('und', { granularity: 'grapheme' });
const WORD_SEGMENTS = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('und', { granularity: 'word' }) : null;
/** Cut after the cap-th word, where a "word" is a linguistic segment — so spaceless scripts (Japanese,
 *  Chinese, Thai) count and cut at word boundaries too, instead of sailing past a whitespace count. */
function capReplyWordsLinguistic(text, maxWords) {
    const cap = Number.isSafeInteger(maxWords) && maxWords > 0 ? maxWords : REPLY_MAX_WORDS;
    const s = String(text == null ? '' : text);
    if (!WORD_SEGMENTS) return capReplyWords(s, cap);
    let seen = 0;
    for (const seg of WORD_SEGMENTS.segment(s)) {
        if (!seg.isWordLike) continue;
        seen += 1;
        if (seen > cap) return `${s.slice(0, seg.index).trimEnd()}…`;
    }
    return s;
}
function capReplyChars(text, maxChars) {
    const cap = Number.isInteger(maxChars) && maxChars > 1 ? maxChars : CHAT_REPLY_MAX_CHARS;
    let s = String(text == null ? '' : text);
    if (s.length <= cap) return s;
    // Give the content the budget rather than cutting a padded answer down to an ellipsis.
    // Do not trim a combining or prepend cluster in half, even at the outer edges.
    const start = s.length - s.trimStart().length;
    if (start === s.length) return '…';
    const original = GRAPHEMES.segment(s);
    const last = original.containing(s.trimEnd().length - 1);
    s = s.slice(original.containing(start).index, last.index + last.segment.length);
    if (s.length <= cap) return s;
    const budget = cap - 1; // leave room for the ellipsis
    let end = 0, boundary = 0;
    for (const { segment, index } of GRAPHEMES.segment(s)) {
        const next = index + segment.length;
        if (next > budget) break;
        if (!segment.trim()) {
            if (end) boundary = end;
        } else {
            end = next;
            if (/^[。！？.!?；;：:、，,]/u.test(segment)) boundary = end;
        }
    }
    // Prefer a readable break when it uses at least half the budget; both paths end on a whole cluster.
    return `${s.slice(0, boundary && boundary >= Math.floor(budget / 2) ? boundary : end)}…`;
}
function capReply(text, { maxWords = REPLY_MAX_WORDS, maxChars = CHAT_REPLY_MAX_CHARS } = {}) {
    return capReplyChars(capReplyWordsLinguistic(text, maxWords), maxChars);
}

// Chat namespaces by the Actor service, so keep the agent in the identity. Preserve keys the prior format
// could send. For other keys use a disjoint namespace (no colon), not a lossy character replacement.
function replyTransportKey(agentId, rawKey) {
    if (!rawKey) return '';
    const scoped = `${agentId}:${rawKey}`;
    if (scoped.length > 160 && scoped.isWellFormed()) return createHash('sha256').update(scoped).digest('hex');
    if (scoped.length <= 160 && !/[^A-Za-z0-9:._-]/.test(scoped)) return scoped;
    return `fabric-reply.${createHash('sha256').update(JSON.stringify([agentId, rawKey])).digest('hex')}`;
}

const assignmentKey = (agentId, workKey) => 'fabric:' + createHash('sha256').update(agentId + '\0' + workKey).digest('hex');

/** The trigger text a run starts from, with the pointer rather than a pasted page (plan W6.7). */
function inputFor(trigger, ticket, recoveryNote = null, budgetUsd = null) {
    const who = trigger.actor && trigger.actor.kind === 'person' ? 'A person' : trigger.actor && trigger.actor.kind === 'bot' ? 'A bot' : 'A system';
    const scope = clip(ticket && ticket.mandate && ticket.mandate.scope, 400);
    const budget = { ...(ticket && ticket.mandate && ticket.mandate.budget ? ticket.mandate.budget : {}), ...(budgetUsd != null ? { usd: budgetUsd } : {}) };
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
    const replyMaxWords = config && config.fabric && Number.isSafeInteger(config.fabric.replyMaxWords) && config.fabric.replyMaxWords > 0
        ? config.fabric.replyMaxWords : REPLY_MAX_WORDS;
    const prepareReply = (kind, text) => capReply(text, {
        maxWords: replyMaxWords, maxChars: kind === 'mail' ? MAIL_REPLY_MAX_CHARS : CHAT_REPLY_MAX_CHARS,
    });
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
    /** May this Ticket start one more run right now? Asked from fresh state, right before the run starts. */
    function standNow(state, ticket) {
        if (!ticket || ticket.state !== 'open') return { ok: false, reason: 'The job has ended, so nothing more was run.' };
        return standing(ticket, state.meta[ticket.id], state.policy);
    }
    /**
     * The same question inside the task's own insert, from the aggregate as it is committed now: a stop, a deletion, a
     * demotion or spend that landed while the run was being prepared refuses it there, so the task is never committed.
     * Runs of this Ticket still going hold their whole cap (a run that ended before its report landed holds what it
     * cost): two runs at once never get the same budget left. A run with nothing left beside them waits for them.
     */
    async function standInsert(owner, agentId, ticketId) {
        const row = await s.db.maybe('SELECT state FROM actor_work_fabric WHERE agent_id = $1 AND owner = $2 FOR SHARE', [agentId, owner]);
        const state = row && (typeof row.state === 'string' ? JSON.parse(row.state) : row.state);
        const ticket = state && state.tickets && Object.hasOwn(state.tickets, ticketId) ? state.tickets[ticketId] : null;
        if (!ticket) return { ok: false, reason: 'The job is gone, so nothing was run.' };
        const stand = standNow(state, ticket);
        if (!stand.ok || !(Number(ticket.mandate && ticket.mandate.budget && ticket.mandate.budget.usd) > 0)) return stand;
        const meta = state.meta[ticketId] || {}, counted = new Set(meta.spent_tasks || []);
        const known = [...new Set([...(meta.tasks || []), meta.task_id].filter(Boolean))];
        const rows = await s.db.many(`SELECT id, state, budget_task, cost_usd FROM tasks WHERE requester = $1 AND (id = ANY($4::text[])
            OR id IN (SELECT task_id FROM actor_fabric_tasks WHERE owner = $1 AND agent_id = $2 AND ticket_id = $3))`, [owner, agentId, ticketId, known]);
        let held = 0;
        for (const r of rows) {
            if (counted.has(r.id)) continue;
            held += FINISHED.includes(r.state) ? Number(r.cost_usd) || 0 : Math.max(Number(r.budget_task) || 0, Number(r.cost_usd) || 0);
        }
        const left = Math.round((stand.budget_usd - held) * 1e6) / 1e6;
        if (left <= 1e-9) return { ok: false, wait: true, reason: 'The runs already going on this job hold what is left of its budget, so this one waits for them to end.' };
        return { ok: true, budget_usd: left };
    }

    /** The executor port: one run of the owner's agent for the Ticket, its task id bound to the Ticket. */
    async function assign(owner, agentId, ticket, trigger, parentId = null, workKey = null, recoveryNote = null, workId = null, stand = null) {
        // A lease can expire after the task committed but before its work item settled. Replaying the
        // same stored work must recover that task, including after a process restart.
        const idempotencyKey = workKey ? assignmentKey(agentId, workKey) : null;
        const existing = async () => idempotencyKey ? s.db.maybe(`SELECT t.* FROM tasks t JOIN actor_fabric_tasks ft ON ft.task_id = t.id
            WHERE t.requester = $1 AND t.idem_key = $2 AND ft.agent_id = $3 AND ft.ticket_id = $4`, [owner, idempotencyKey, agentId, ticket.id]) : null;
        // An unbound task runs untracked: its claim must not settle, or a sibling could close the Ticket under
        // it. The failure is never permanent, so the claim retries and the replay above binds the same task.
        const bind = async (task) => {
            try {
                await fabric.command(owner, agentId, 'bind', { ticket_id: ticket.id, task_id: task.id, ...(workId ? { work_id: workId } : {}) });
            } catch (err) {
                log.warn && log.warn('[Actor] fabric bind:', ticket.id, (err && err.message) || err);
                throw new Error('The task started but is not yet bound to its Ticket');
            }
            return task;
        };
        const prior = await existing();
        if (prior) return bind(prior);
        // A task already started for this work binds above; a new one starts only while the mandate still stands.
        if (!stand || !stand.ok) throw Object.assign(new Error((stand && stand.reason) || 'The job has no mandate now, so nothing was run.'), { permanent: true });
        const agent = await agentOf(owner, agentId);
        if (ticket.mandate && ticket.mandate.budget && Number(ticket.mandate.budget.usd) <= 0) {
            throw Object.assign(new Error('The mandate has a zero budget, so nothing was run.'), { permanent: true });
        }
        // Each run gets what is left of the mandate's budget, never the whole budget again.
        const budgetUsd = ticket.mandate && ticket.mandate.budget ? stand.budget_usd : null;
        let out;
        try { out = await run(ctx, agent, inputFor(trigger, ticket, recoveryNote, budgetUsd), {
            budgetUsd,
            idempotencyKey,
            origin: trigger.actor && trigger.actor.kind === 'person' ? 'person' : 'routine',
            assignmentLevel: 'ask',
            parentId,
            // The binding commits with the task's own insert, so a run can never end without a report target.
            afterInsert: async (task) => {
                const still = await standInsert(owner, agentId, ticket.id);
                if (!still.ok) throw Object.assign(new Error(still.reason), { permanent: !still.wait });
                if (budgetUsd != null && still.budget_usd != null) {
                    await s.db.query('UPDATE tasks SET budget_task = $2 WHERE id = $1 AND budget_task > $2', [task.id, still.budget_usd]);
                }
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
        return bind(out?.task || await existing());
    }

    /** A definite refusal is committed with this work claim, never as an unfenced Ticket end. */
    function reportFailure(ticket, err) {
        if (!err?.permanent) throw err;
        const reason = err.message;
        const report = {
            ticket_id: ticket.id, assignment_id: ticket.id, state: 'failed',
            summary: clip(reason || 'The agent could not start.', 600), pr: null, tests_run: [],
            risks: [clip(reason || 'The agent could not start.', 300)],
        };
        contracts.assertValid('agent.report@1', report);
        return { assignment_failure: report };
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

        async launch(payload, { idempotency_key: workKey, work_id: workId } = {}) {
            // Read the Ticket again now: the stored copy is from when the work was queued, and the owner may have
            // stopped it, demoted its lane or spent its budget since.
            const state = await snapshot(owner, agentId);
            const ticket = state.tickets[payload.ticket.id] || payload.ticket;
            const trigger = state.triggers[ticket.trigger_id];
            if (!trigger) throw new Error('The Ticket has no originating Trigger');
            try { await assign(owner, agentId, ticket, trigger, null, workKey, payload.recovery, workId, standNow(state, ticket)); }
            catch (err) { return reportFailure(ticket, err); }
        },

        async input(payload, { idempotency_key: workKey, work_id: workId } = {}) {
            if (payload.context_only) return;
            const state = await snapshot(owner, agentId);
            const ticket = state.tickets[payload.ticket_id];
            const trigger = payload.trigger;
            if (!ticket || !trigger) return;
            const meta = state.meta[ticket.id] || {};
            const parentId = meta.task_id || null;
            try { await assign(owner, agentId, ticket, trigger, parentId, workKey, null, workId, standNow(state, ticket)); }
            catch (err) { return reportFailure(ticket, err); }
        },

        async end() { /* the Ticket ended; its task needs no further message */ },

        async reply(payload, { idempotency_key: workKey, reply_delivery: delivery } = {}) {
            const state = await snapshot(owner, agentId);
            const source = sourceOf(state, payload.source);
            // The owner may remove, narrow or replace the Source between the claim and this send: nothing is sent then,
            // and the reply is dropped as source_no_longer_listens (logged), never settled as delivered.
            if (!source || !Array.isArray(source.scopes) || !source.scopes.includes(payload.source_scope)
                || (delivery && delivery.kind !== source.kind)) {
                throw Object.assign(new Error(source ? 'the source no longer listens in this conversation' : 'the source was removed'),
                    { permanent: true, reason: 'source_no_longer_listens' });
            }
            // Turned off in that gap: nothing is sent, and the reply waits as the claim holds it (no try is counted).
            if (!source.enabled) throw Object.assign(new Error('the source is turned off'), { held: true });
            // Preserve the existing Chat wire key; the same bounded work key also fits Mail.
            const key = replyTransportKey(agentId, String(workKey || payload.key || ''));
            const text = () => delivery ? delivery.text : prepareReply(source.kind, payload.text);
            if (source.kind === 'chat' && chat) {
                // Chat's channel_user_id is an integer (chat.send-request@1); the scope names it as text, so the
                // number is restored here — only from the canonical decimal form (no leading zeros, signs or
                // exponent spellings), and a scope that cannot name one is dropped like an unknown room.
                let room = null;
                if (payload.source_scope === 'global') room = { type: 'global' };
                else {
                    const m = /^channel:(0|[1-9]\d*)$/.exec(String(payload.source_scope || ''));
                    if (m) {
                        const channelUserId = Number(m[1]);
                        if (Number.isSafeInteger(channelUserId) && channelUserId > 0) room = { type: 'channel', channel_user_id: channelUserId };
                    }
                }
                if (!room) throw refusal({ status: 422 }, 'The conversation names no Chat room', 'chat');
                const out = await chat.post({ key, room, text: text() });
                if (!out || !out.ok) throw refusal(out, 'Chat did not accept the reply', 'chat');
                return;
            }
            if (source.kind === 'mail' && mail) {
                const ticket = state.tickets[payload.ticket_id];
                const trigger = ticket && state.triggers[ticket.trigger_id];
                const pointer = trigger && trigger.read_pointer;
                const inboxId = typeof payload.source_scope === 'string' && payload.source_scope.startsWith('inbox:')
                    ? payload.source_scope.slice(6) : null;
                const peer = trigger?.actor?.id;
                if (!pointer || !source.mail_agent || !peer || !inboxId) {
                    throw refusal({ status: 422 }, 'Mail reply is missing its original inbox or recipient', 'mail');
                }
                let messageId;
                try { messageId = decodeURIComponent(String(pointer).split('/').pop()); }
                catch { throw refusal({ status: 422 }, 'Mail reply has an invalid message id', 'mail'); }
                if (!messageId || messageId === 'undefined') throw refusal({ status: 422 }, 'Mail reply is missing its message id', 'mail');
                const gate = taskCtx?.agentMail;
                if (typeof gate?.fabricReply === 'function') {
                    const res = await gate.fabricReply({ owner, agentId, agentName: source.mail_agent, peer, messageId,
                        inboxId, subject: trigger.subject || null, text: text(), key });
                    if (res?.sent || res?.awaiting) return;
                    throw refusal(res?.out, 'Mail did not accept the reply', 'mail');
                }
                // Without the approval gate there is no permission for any other recipient, even at a local domain.
                const { ownsReplyRecipient } = require('../mail/service');
                const person = String(owner).replace(/^user:/, '');
                const own = await ownsReplyRecipient(mail, config, { person, agentId: source.mail_agent, address: peer });
                if (own !== true) throw refusal({ status: own === null ? 503 : 403 }, 'Mail reply needs the owner approval gate', 'mail');
                const out = await mail.reply({ person, agentId: source.mail_agent, messageId, to: peer, body: text(), idempotencyKey: key || null });
                if (!out?.ok || out.data?.sent !== true) throw refusal(out, 'Mail did not accept the reply', 'mail');
            }
        },
    });

    function refusal(out, fallback, kind) {
        const err = new Error(out?.error || out?.code || fallback);
        const st = Number(out?.status) || 0;
        // A missing acknowledgement, throttling, a closed route and Mail's lookup misses all allow retry.
        err.permanent = st >= 400 && st < 500 && st !== 408 && st !== 429
            && !(kind === 'mail' && (st === 404 || out?.code === 'mail.outbound_closed'));
        return err;
    }

    /** One pump: claim and perform work for one agent until its queue is empty or the budget is used. */
    async function pump(owner, agentId, limit = 10) {
        const h = handlers(owner, agentId);
        for (let i = 0; i < limit; i++) {
            const did = await fabric.drain(owner, agentId, h, prepareReply).catch((err) => { log.warn && log.warn('[Actor] fabric work failed:', agentId, (err && err.message) || err); return true; });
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
        if (!ticket) return;
        const work = row.idem_key && state.work.find(w => w.conversation === 'worker:' + ticketId
            && ['launch', 'input'].includes(w.kind) && assignmentKey(agentId, w.key) === row.idem_key);
        await fabric.completeTask(owner, agentId, {
            ticket_id: ticketId, task_id: row.id, report: reportFor(row, ticket), spent_usd: Number(row.cost_usd) || 0,
            trigger_ids: link?.trigger_ids || [], work_id: work?.id, linked: !!link,
        });
    }

    return { handlers, assign, drainAll, pump, onTaskState, ROUTER_HANDLERS };
}

module.exports = { createFabricAdapters, inputFor, reportFor, ASSESS_SYSTEM, ROUTER_HANDLERS, REPLY_MAX_WORDS, CHAT_REPLY_MAX_CHARS, MAIL_REPLY_MAX_CHARS, capReplyWords, capReplyChars, capReply };
