'use strict';

/**
 * The `codes` agent (plan T16/T17): a person's coding task goes to OpenVibe.Codes, which runs it on that person's own
 * machine (openvibe.codes/run: an OpenVibe.Run job placed only on a machine of theirs, added on openvibe.link/machines).
 * Actor calls Codes' task API (Contracts 0.162 codes.task.*) with its own service token (audience openvibe.codes) and
 * X-OV-Subject naming the person; Codes shows Actor only the tasks Actor started for that person. The model use is on
 * the machine's own keys, so Actor meters nothing for it.
 *
 *   createCodes({ config, fetchImpl, tokens?, sleep?, pollMs?, now? }) → { enabled, adapter }
 *     adapter({ task, requester, signal, emit, meter, budgetLeft, taskId, agent? }) → { text, sources, model, handoff? }
 *
 * The adapter starts the task (the Actor task id is its idempotency key, so a retry never starts a second one),
 * reports each state change, and waits for the end. When the machine is still working as Actor's own task time runs
 * out, the answer says so and links the task's live page, and carries `handoff` { state, task_id, url } so the task is
 * shown as not finished (tasks/handoff.js); when the task is cancelled, the Codes task is cancelled too.
 * `agent` names the harness that runs it (Codes validates it; absent, Codes' router picks). 'muse' runs it through
 * Muse Code on the person's own machine, on their own Muse sign-in with contributor mode off.
 * Off (enabled false) without ACTOR_CODES_URL or without Actor's client secret.
 */
const { serviceAuth } = require('openvibe-contracts');
const { ProviderError } = require('./providers');

const USER_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const TASK_ID = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const LABEL = {
    queued: 'Waiting for your machine', placed: 'Sent to your machine', running: 'Your machine is working on it',
    succeeded: 'Finished', failed: 'Failed', cancelled: 'Cancelled', expired: 'No machine of yours took it in time',
};
// A repository the task names: an https URL with an owner and a name (GitHub, GitLab, Codeberg, a Forgejo …).
const REPO = /https:\/\/[a-z0-9.-]+\.[a-z]{2,}\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/;
// A harness id, as Codes' job input reads it (harness/job.js parseArgs).
const HARNESS = /^[a-z0-9-]{1,40}$/;
// What a machine answers when the named harness cannot run there (an old job runner, a missing CLI or sign-in).
const NOT_AVAILABLE = /not available here|unknown agent|no agent|not installed|not signed in|sign in/i;

const personOf = (requester) => (typeof requester === 'string' && requester.startsWith('user:') ? requester.slice(5) : null);

/** The first repository URL in the task text, without a trailing .git or punctuation; null when there is none. */
function repoIn(text) {
    const m = REPO.exec(String(text || ''));
    if (!m) return null;
    return m[0].replace(/[.,;:!?)]+$/, '').replace(/\.git$/, '');
}

/** The ended task's answer for the person, in Markdown. */
function answerOf(t) {
    const r = t.result || {};
    const lines = [];
    const took = typeof r.duration_ms === 'number' ? `, ${Math.max(1, Math.round(r.duration_ms / 1000))} s` : '';
    lines.push(`**Done on your machine**${r.agents && r.agents.length ? ` (${r.agents.join(', then ')}${took})` : took ? ` (${took.slice(2)})` : ''}.`);
    if (r.summary) lines.push('', r.summary.trim());
    const files = Array.isArray(r.files) ? r.files : [];
    if (files.length) {
        const shown = files.slice(0, 20).map((f) => `\`${f.path}\` (+${f.added == null ? '·' : f.added} −${f.removed == null ? '·' : f.removed})`);
        lines.push('', `**Changed files:** ${shown.join(', ')}${files.length > 20 ? ` and ${files.length - 20} more` : ''}`);
    } else {
        lines.push('', 'No files changed.');
    }
    if (r.patch) {
        const cut = r.patch.length > 3000;
        lines.push('', '```diff', r.patch.slice(0, 3000).replace(/```/g, '``​`'), '```', ...(cut || r.patch_truncated ? ['(The whole patch is on the task page.)'] : []));
    }
    if (r.push && r.push.pushed) lines.push('', `Pushed to the branch [${r.push.branch}](${r.push.branch_url})${r.push.pull_request ? ` · [pull request](${r.push.pull_request})` : ''}.`);
    lines.push('', `[The task on OpenVibe.Codes](${t.url})`);
    return lines.join('\n');
}

/**
 * What the person does when the named harness cannot run: Muse Code means their own Muse sign-in on their own
 * machine (installed, signed in, and the job runner new enough to know it). Other harnesses keep Codes' own words.
 */
function harnessSetup(harness, pages, detail) {
    if (harness === 'muse') {
        return 'Muse Code cannot run on your machine yet. On it: install it (`curl -fsSL https://dev.meta.ai/install.sh | sh`), '
            + 'sign in with your own Muse plan (`muse login`), name its login for your jobs (run the Link installer again with '
            + '--plan-logins), and update the Codes job runner there (run the installer again with --worker). Link\u2019s window '
            + `shows whether it is ready (its Codes section). Then send the task again, or start one at ${pages}/run.`;
    }
    return (detail ? `${detail} ` : '') + `The coding agent "${harness}" cannot run right now. You can also start the task yourself at ${pages}/run.`;
}

/** Validate the Codes v1 session envelope before its untrusted harness output enters Actor's step stream. */
function sessionEventsOf(page, taskId) {
    if (!page || page.task_id !== taskId || !Array.isArray(page.lines)) return [];
    const allowed = new Set(['step', 'tool', 'tool_result', 'done']);
    return page.lines.filter(line => line && Number.isSafeInteger(line.seq) && line.seq > 0 && allowed.has(line.kind)
        && line.body && typeof line.body === 'object' && !Array.isArray(line.body) && line.body.t === line.kind)
        .sort((a,b) => a.seq - b.seq).slice(-500);
}

function createCodes({ config, fetchImpl = globalThis.fetch, tokens: tokensOverride = null, sleep = (ms, signal) => new Promise((ok) => { const h = setTimeout(ok, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(h); ok(); }, { once: true }); }), pollMs = 3000, now = () => Date.now() }) {
    const base = config.services.codesUrl;
    const pages = config.services.codesPublicUrl || 'https://openvibe.codes';
    const enabled = !!(base && (tokensOverride || config.oauth.clientSecret));
    const tokens = !enabled ? null : tokensOverride || serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.codes', scope: 'codes.task.start codes.task.read codes.task.cancel', fetchImpl,
    });

    async function call(method, path, subject, { body, signal } = {}) {
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
        const res = await fetchImpl(`${base}/api/v1${path}`, {
            method,
            headers: { Accept: 'application/json', 'X-OV-Subject': subject, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokens.authHeaders()) },
            body: body ? JSON.stringify(body) : undefined, signal: sig,
        });
        const data = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, data };
    }
    /**
     * Stop a Codes task and say whether it is stopped. Codes answers a cancel with 200 and the task even when the job on
     * the machine could not be stopped, so the task's own state is the proof: a reply that is not ok, or a task that is
     * not in an end state (checked once more with a read), means the machine may still be working.
     * → { stopped, state, url }
     */
    async function stopTask(subject, id) {
        const asked = await call('POST', `/tasks/${id}/cancel`, subject).catch(() => null);
        let t = asked && asked.ok && asked.data ? asked.data : null;
        if (!t || !TERMINAL.has(t.state)) {
            const read = await call('GET', `/tasks/${id}`, subject).catch(() => null);
            if (read && read.ok && read.data) t = read.data;
        }
        return { stopped: !!t && TERMINAL.has(t.state), state: t && t.state ? String(t.state) : 'unknown', url: t && typeof t.url === 'string' ? t.url : null };
    }
    /** The owner's own stop of a Codes task Actor started for them (Feed requests' Take over): { stopped, state } or an error. */
    async function cancel({ requester, task_id: id }) {
        const subject = personOf(requester);
        if (!enabled || !subject || !USER_SUBJECT.test(subject) || !TASK_ID.test(String(id))) return { stopped: false, state: 'unknown', url: null };
        return stopTask(subject, id);
    }
    async function sessionPage(taskId, subject, signal) {
        const lines = [];
        let after = 0, complete = false;
        for (let pageN = 0; pageN < 20; pageN++) {
            const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
            const res = await fetchImpl(`${base}/run/tasks/${encodeURIComponent(taskId)}/session.json?after=${after}`, {
                headers: { Accept: 'application/json', 'X-OV-Subject': subject, ...(await tokens.authHeaders()) }, signal: sig,
            });
            if (!res.ok) return null;
            const page = await res.json().catch(() => null);
            if (!page || page.task_id !== taskId || !Array.isArray(page.lines)) return null;
            lines.push(...page.lines);
            complete = page.complete === true;
            if (!page.has_more || !Number.isSafeInteger(page.next_after) || page.next_after <= after) break;
            after = page.next_after;
        }
        return { task_id: taskId, lines, complete };
    }
    const why = (r) => (r.data && (r.data.detail || r.data.title)) || `OpenVibe.Codes answered ${r.status}`;

    /**
     * A private repository on OpenVibe Git for work that names none: in the person's namespace, named from the words and
     * this task's id and begun with a README. → its https address,
     * or null when Git cannot (not connected, no username, refused).
     */
    async function scratchRepo(task, person, taskId, emit) {
        let git;
        try { git = require('../runtime/tools/_git').gitFor({ config, fetch: fetchImpl }); } catch { return null; }
        if (!git || !git.enabled) return null;
        const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'into', 'make', 'build', 'write', 'create', 'please', 'some', 'code', 'test', 'small', 'simple']);
        const words = String(task).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 2 && !STOP.has(w)).slice(0, 4).join('-') || 'work';
        const tail = String(taskId || Date.now().toString(36)).toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6);
        const name = `${words}-${tail}`.slice(0, 80);
        const out = await git.call('POST', '/repos', person, { name, description: `Made by Actor for: ${String(task).replace(/\s+/g, ' ').slice(0, 200)}`, visibility: 'private', starter: 'empty' }).catch((err) => ({ ok: false, error: String(err && err.message) }));
        // A collision is not a receipt: a namespace may belong to a different person after a rename.
        // Never manufacture an address, or continue work in an unconfirmed repository.
        if (!out.ok || !git.owned(out.data, person) || out.data.visibility !== 'private'
            || out.data.full_name.split('/')[1] !== name) return null;
        const url = out.data.html_url;
        try { await emit({ step: 'text', text: `Made a private repository for this work: ${url}` }); } catch { /* courtesy */ }
        return url;
    }

    async function adapter({ task, requester, signal, emit, taskId = null, agent = null }) {
        if (!enabled) throw new ProviderError('OpenVibe.Codes is not connected to this server', { code: 'actor.agent.unavailable' });
        const subject = personOf(requester);
        if (!subject || !USER_SUBJECT.test(subject)) {
            throw new ProviderError(`Coding tasks run on your own machine through OpenVibe.Codes, so they need you signed in on openvibe.actor. You can also start one yourself at ${pages}/run`, { code: 'actor.agent.unavailable' });
        }
        let repo = repoIn(task);
        // Nothing named: the work gets a private repository of its own on OpenVibe Git, in the person's namespace
        // (11-18: "Test code something" never reached Codes, because nothing could run without a repository).
        if (!repo) repo = await scratchRepo(task, subject, taskId, emit);
        if (!repo) throw new ProviderError('Name the repository to work on, as its https address (for example https://github.com/you/project), and say what to change.', { code: 'actor.task.no_repo' });
        const harness = typeof agent === 'string' && HARNESS.test(agent) ? agent : null;
        if (agent != null && !harness) throw new ProviderError(`No coding agent is called "${String(agent).slice(0, 40)}".`, { code: 'actor.task.bad_agent' });
        await emit({ step: 'tool_call', tool: 'codes.task.start', input: repo });
        // The start is not cut off by a stop (Take over, a cancel): Codes may already have made the task, and its answer
        // is the only way to know which one to stop. It still gives up after call's own 20 s; a stop that came while it
        // was asked stops the task it names (the finally below).
        const body = { repo, prompt: String(task).slice(0, 8000), ...(harness ? { agent: harness } : {}), ...(taskId ? { idempotency_key: String(taskId).slice(0, 128) } : {}) };
        let started;
        try {
            started = await call('POST', '/tasks', subject, { body });
        } catch (err) {
            // Its answer was lost after a stop: asked once more with the same key, Codes answers with the task it made
            // (or makes it now), so it can be stopped. Without a stop, a lost start fails as before.
            if (!(signal && signal.aborted && body.idempotency_key)) throw err;
            started = await call('POST', '/tasks', subject, { body });
        }
        if (started.status === 409 && started.data && started.data.code === 'codes.no_project') {
            throw new ProviderError(`Before Actor can send coding work to your machine: add the machine at https://openvibe.link/machines, then start one task yourself at ${pages}/run (it picks the project your tasks run in).`, { code: 'actor.agent.unavailable' });
        }
        if (started.status === 422 && started.data && started.data.code === 'codes.agent_unknown') {
            throw new ProviderError(harnessSetup(harness, pages, started.data.detail), { code: 'actor.agent.unavailable' });
        }
        if (!started.ok || !started.data || !started.data.task) throw new ProviderError(why(started), { code: 'actor.agent.failed' });
        if (!TASK_ID.test(String(started.data.task.id))) throw new ProviderError('OpenVibe.Codes answered with no task id', { code: 'actor.agent.failed' });
        let t = started.data.task;
        // Wait for the end, inside Actor's own task time: past it, the answer is the task's live page.
        const deadline = now() + Math.max(5_000, (config.taskTimeoutMs || 180_000) - 25_000);
        let shown = t.state;
        let refused = null;
        try {
            await emit({ step: 'tool_result', tool: 'codes.task.start', text: `${LABEL[t.state] || t.state}: ${t.url}` });
            while (!TERMINAL.has(t.state) && now() < deadline) {
                await sleep(pollMs, signal);
                if (signal && signal.aborted) break;
                const r = await call('GET', `/tasks/${t.id}`, subject, { signal });
                if (r.ok && r.data) t = r.data;
                if (t.state !== shown) {
                    shown = t.state;
                    // A terminal state is said by what follows: the answer, or why it stopped. "Finished." came before
                    // "The agents on your machine did not finish" (the owner's screenshot, 2026-11-19).
                    if (!TERMINAL.has(t.state)) await emit({ step: 'text', text: `${LABEL[t.state] || t.state}.` });
                }
            }
        } finally {
            if (signal && signal.aborted && !TERMINAL.has(t.state)) {
                const stop = await stopTask(subject, t.id);
                if (!stop.stopped) refused = { state: stop.state, task_id: t.id, url: stop.url || t.url };
            }
        }
        if (signal && signal.aborted) {
            // Codes did not stop the job: Actor's run ends, but the machine may keep editing, and the answer says so.
            if (refused) {
                const err = new ProviderError(`OpenVibe.Codes did not stop the job on your machine, so it may still be working: ${refused.url}`, { code: 'actor.agent.cancel_refused' });
                err.handoff = refused;
                throw err;
            }
            throw new ProviderError('cancelled', { code: 'actor.task.cancelled' });
        }
        const sources = [t.url];
        if (!TERMINAL.has(t.state)) {
            return { text: `${LABEL[t.state] || t.state}, and it is not done yet. Follow it live, and see the change when it ends: [the task on OpenVibe.Codes](${t.url})`, sources, model: 'openvibe-codes', handoff: { state: t.state, task_id: t.id, url: t.url } };
        }
        if (t.state === 'expired') throw new ProviderError(`No machine of yours took the task in time. Is it online at https://openvibe.link/machines, with the Codes job runner (install it with --worker)? The task: ${t.url}`, { code: 'actor.agent.failed' });
        const failure = t.state !== 'succeeded' ? (t.error || '') : (!t.result || !t.result.ok ? ((t.result && t.result.error) || '') : null);
        if (failure != null) {
            // The machine could not run the named harness (an old runner, a missing CLI or sign-in): say how to set
            // it up instead of repeating the runner's words.
            if (harness && NOT_AVAILABLE.test(failure)) throw new ProviderError(harnessSetup(harness, pages, failure), { code: 'actor.agent.unavailable' });
            if (t.state !== 'succeeded') throw new ProviderError(`The task ${t.state === 'cancelled' ? 'was cancelled' : 'failed'}${t.error ? `: ${t.error}` : ''}. ${t.url}`, { code: 'actor.agent.failed' });
            throw new ProviderError(`The agents on your machine did not finish${t.result && t.result.error ? `: ${t.result.error}` : ''}. ${t.url}`, { code: 'actor.agent.failed' });
        }
        let text = answerOf(t);
        if (config.codesSessionBridge === true) {
            const page = await sessionPage(t.id, subject, signal).catch(() => null);
            const lines = sessionEventsOf(page, t.id);
            for (const line of lines) await emit({ step: 'tool_result', tool: `codes.session.${line.kind}`, text: JSON.stringify(line.body).slice(0, 3000) });
            const done = [...lines].reverse().find(line => line.kind === 'done' && line.body.ok === true);
            if (done && typeof done.body.text === 'string' && done.body.text.trim()) text += `\n\nCodes session result: ${done.body.text.trim().slice(0, 4000)}`;
        }
        return { text, sources, model: (t.result.agents || [])[0] || 'openvibe-codes' };
    }

    // call: the same service token for the person, for the other /api/v1 routes a tool reaches (spare_usage).
    return { enabled, adapter, call, cancel };
}

module.exports = { REPO, createCodes, repoIn, answerOf, personOf, sessionEventsOf, harnessSetup };
