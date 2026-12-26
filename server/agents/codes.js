'use strict';

/**
 * The `codes` agent (plan T16/T17): a person's coding task goes to OpenVibe.Codes, which runs it on that person's own
 * machine (openvibe.codes/run: an OpenVibe.Run job placed only on a machine of theirs, added on openvibe.link/machines).
 * Actor calls Codes' task API (Contracts 0.162 codes.task.*) with its own service token (audience openvibe.codes) and
 * X-OV-Subject naming the person; Codes shows Actor only the tasks Actor started for that person. The model use is on
 * the machine's own keys, so Actor meters nothing for it.
 *
 *   createCodes({ config, fetchImpl, tokens?, sleep?, pollMs?, now? }) → { enabled, adapter }
 *     adapter({ task, requester, signal, emit, meter, budgetLeft, taskId, agent?, repo?, handoffNote?, runNote? })
 *       → { text, sources, model, handoff, note_delivery? }
 *     stop({ requester, taskId }) → { state } | null   the Stop passed on to one Codes task (the state Codes answers)
 *     look({ requester, taskId }) → { state } | null   where one Codes task stands now, read only (a hand-off Actor
 *                                                    stopped following at its time limit, read again when its owner looks)
 *
 * The adapter starts the task (the Actor task id is its idempotency key, so a retry never starts a second one),
 * reports each state change, and waits for the end. When the machine is still working as Actor's own task time runs
 * out, the answer says so and links the task's live page; when Codes stopped answering, it says the state is not known.
 * A start whose reply was lost (no answer, a 5xx, an unreadable success) is asked once more with the same key; anything
 * but the task itself then leaves it not known, and an unkeyed start is never asked twice. A Stop given while a progress
 * step is being written stops the start (or the second ask) before it is sent: only a start already in flight is left
 * to answer. When the person cancels the task, even while the start is in flight, the Codes task is cancelled too, and
 * the stop is said as confirmed (Codes answers it cancelled, or nothing was ever sent or taken), already ended, or asked
 * but not confirmed (Codes answers a task it has only reserved, with no job yet, as still queued: the stop is asked a
 * few times, and `stop` asks it again later for a repeat Stop); an Actor restart cancels nothing: the boot follows
 * the same task again with the same key (tasks/engine.js resumeInterrupted), which Codes answers with the task it has,
 * and `repo` is the repository the first run sent to Codes, so following it never makes another one. Every answer,
 * every stop, and every error about a task Codes took or may have taken carries `handoff`
 * { state, task_id, url }: the task's own end (succeeded, failed, cancelled, expired) when it ended, 'unknown' when it is
 * not known. Only an error raised before anything reached Codes, or after Codes answered and took nothing, carries none.
 * `agent` names the harness that runs it (Codes validates it; absent, Codes' router picks). 'muse' runs it through
 * Muse Code on the person's own machine, on their own Muse sign-in with contributor mode off.
 * `handoffNote` is what an earlier run of the same task leaves for Codes that it must not miss (today: its approvals
 * still waiting for the person, agents/open-approvals.js): it follows the task in the prompt only, whole and never left
 * out (promptWith).
 * `runNote` is an earlier run's note of its work (runtime/handoff.js: plan, next step, checked public results): it
 * follows the task in the prompt only, whole or not at all, in the room the task and `handoffNote` leave (it never cuts
 * the task), and `note_delivery` (also on a thrown error) says whether it reached Codes: 'delivered', 'refused',
 * 'not_sent' or 'unknown' (the start may have reached it, or Codes answered a task an earlier start made).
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
// How many times a Stop is asked of a Codes task that does not end at once (a reserved task has no job to cancel yet).
const STOP_ASKS = 3;
// What a machine answers when the named harness cannot run there (an old job runner, a missing CLI or sign-in).
const NOT_AVAILABLE = /not available here|unknown agent|no agent|not installed|not signed in|sign in/i;

/** A Stop the person gave (a cancel or Actor's own deadline); Actor restarting ('shutdown') is not one. */
const stopAsked = (signal) => !!(signal && signal.aborted && signal.reason !== 'shutdown');
/** Where the hand-off stands, on the error: a caller keeps an unknown one open instead of calling it failed. */
const withHandoff = (err, handoff) => Object.assign(err, { handoff });

const personOf = (requester) => (typeof requester === 'string' && requester.startsWith('user:') ? requester.slice(5) : null);

/** The first repository URL in the task text, without a trailing .git or punctuation; null when there is none. */
function repoIn(text) {
    const m = REPO.exec(String(text || ''));
    if (!m) return null;
    return m[0].replace(/[.,;:!?)]+$/, '').replace(/\.git$/, '');
}

const PROMPT_MAX = 8000;
/** The note that must go (`handoffNote`), or '' for none or one that could never fit (not one this server writes). */
const mustOf = (note) => (typeof note === 'string' && note && note.length + 2 < PROMPT_MAX ? note : '');
/**
 * The characters an earlier run's work note (`runNote`) may use in the prompt: what the whole task and the note that
 * must go (`note`, the approvals still waiting) leave. The run's note never cuts the task.
 */
const noteRoom = (task, note = '') => {
    const must = mustOf(note);
    return Math.max(0, PROMPT_MAX - String(task).slice(0, PROMPT_MAX).length - 2 - (must ? must.length + 2 : 0));
};

/**
 * The prompt Codes gets (codes.task-start-request@1 holds 8,000 characters): the task first, then an earlier run's
 * work note (runtime/handoff.js) when it fits whole beside the whole task, then the note that must go. That last note
 * is never cut and never left out (a cut or missing note loses the line that says what not to do): a task too long for
 * both gives up its end instead, as a task over 8,000 characters always has. A note that could never fit (it holds at
 * most ten ids and links, so not one this server writes) is left out. The run's note is never cut either (a cut note
 * could lose the lines that say what is not known), and never takes room from the task: without room it is left out.
 * The repository is read from the task alone, never from a note, so a link in a note never picks the repository.
 * `carried` says whether the run's note is in the prompt.
 */
function promptOf(task, note, runNote = null) {
    const must = mustOf(note);
    const run = typeof runNote === 'string' ? runNote : '';
    if (run && run.length <= noteRoom(task, must)) {
        return { prompt: [String(task).slice(0, PROMPT_MAX), run, ...(must ? [must] : [])].join('\n\n'), carried: true };
    }
    if (!must) return { prompt: String(task).slice(0, PROMPT_MAX), carried: false };
    return { prompt: `${String(task).slice(0, PROMPT_MAX - 2 - must.length)}\n\n${must}`, carried: false };
}

/** The prompt alone (promptOf). */
function promptWith(task, note, runNote = null) {
    return promptOf(task, note, runNote).prompt;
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
        // Actor's own service token comes first: when it cannot be had, nothing has left Actor (`unsent`), so nothing
        // can have reached Codes either.
        let auth;
        try { auth = await tokens.authHeaders(); } catch (err) { throw Object.assign(new Error(`no service token for OpenVibe.Codes: ${(err && err.message) || err}`), { unsent: true }); }
        const res = await fetchImpl(`${base}/api/v1${path}`, {
            method,
            headers: { Accept: 'application/json', 'X-OV-Subject': subject, ...(body ? { 'Content-Type': 'application/json' } : {}), ...auth },
            body: body ? JSON.stringify(body) : undefined, signal: sig,
        });
        const data = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, data };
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
     * The Stop passed on to one Codes task. Codes skips the cancel of a task it has reserved but not yet given a job and
     * answers it as it is (queued), so a state that is not an end is asked again, a few times a moment apart.
     * → the state Codes last answered, or null when it never answered the task.
     */
    async function cancelTask(subject, codesTaskId) {
        let after = null;
        for (let ask = 0; ask < STOP_ASKS; ask++) {
            if (ask) await sleep(Math.min(pollMs, 1000));
            const r = await call('POST', `/tasks/${codesTaskId}/cancel`, subject).catch(() => null);
            const said = r && r.ok && r.data && r.data.id === codesTaskId && typeof r.data.state === 'string' ? r.data.state : null;
            if (said != null) after = said;
            if (TERMINAL.has(after)) break;
        }
        return after;
    }
    /** A Stop passed on later (a repeat Stop, or a Stop that found no link in the run): → { state } | null. */
    async function stop({ requester, taskId: codesTaskId }) {
        const subject = personOf(requester);
        if (!enabled || !subject || !USER_SUBJECT.test(subject) || !TASK_ID.test(String(codesTaskId))) return null;
        const state = await cancelTask(subject, codesTaskId);
        return state == null ? null : { state };
    }

    /** One Codes task as it stands now, read only (codes.task.read): → { state } | null when Codes did not answer it. */
    async function look({ requester, taskId: codesTaskId }) {
        const subject = personOf(requester);
        if (!enabled || !subject || !USER_SUBJECT.test(subject) || !TASK_ID.test(String(codesTaskId))) return null;
        const r = await call('GET', `/tasks/${codesTaskId}`, subject).catch(() => null);
        return r && r.ok && r.data && r.data.id === codesTaskId && typeof r.data.state === 'string' ? { state: r.data.state } : null;
    }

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

    async function adapter(args) {
        // Whether an earlier run's work note reached Codes rides on the answer and on any error (engine.js settles its
        // receipt). The approvals note (`handoffNote`) always goes with the prompt, so it has no delivery of its own.
        const note = typeof args.runNote === 'string' && args.runNote ? args.runNote : null;
        const seen = { delivery: note ? 'not_sent' : null };
        try {
            const out = await run(args, note, seen);
            return seen.delivery ? { ...out, note_delivery: seen.delivery } : out;
        } catch (err) {
            if (seen.delivery && err && typeof err === 'object') err.noteDelivery = seen.delivery;
            throw err;
        }
    }

    async function run({ task, requester, signal, emit, taskId = null, agent = null, repo: sentRepo = null, handoffNote = null }, note, seen) {
        /** The task ends cancelled, after one step saying how the stop went (said plainly when nothing can be running). */
        const stopped = async (text, handoff, sure = false) => {
            try { await emit({ step: 'text', text, ...(sure ? {} : { is_error: true }) }); } catch { /* the task is ending */ }
            return withHandoff(new ProviderError('cancelled', { code: 'actor.task.cancelled' }), handoff);
        };
        if (!enabled) throw new ProviderError('OpenVibe.Codes is not connected to this server', { code: 'actor.agent.unavailable' });
        const subject = personOf(requester);
        if (!subject || !USER_SUBJECT.test(subject)) {
            throw new ProviderError(`Coding tasks run on your own machine through OpenVibe.Codes, so they need you signed in on openvibe.actor. You can also start one yourself at ${pages}/run`, { code: 'actor.agent.unavailable' });
        }
        // A Stop the person gave before anything was sent: nothing reached Codes, so nothing can be running, and nothing
        // is made for it either (not even the scratch repository below).
        if (stopAsked(signal)) throw await stopped('Stopped before anything was sent to your machine.', { state: 'cancelled', task_id: null, url: `${pages}/run` }, true);
        // Following a task Codes already has (a restart): the repository it was sent with. Making the private one again
        // is refused (its name exists), which said "Name the repository" while the machine went on with the work.
        let repo = repoIn(sentRepo) || repoIn(task);
        // Nothing named: the work gets a private repository of its own on OpenVibe Git, in the person's namespace
        // (11-18: "Test code something" never reached Codes, because nothing could run without a repository).
        if (!repo) repo = await scratchRepo(task, subject, taskId, emit);
        if (!repo) throw new ProviderError('Name the repository to work on, as its https address (for example https://github.com/you/project), and say what to change.', { code: 'actor.task.no_repo' });
        const harness = typeof agent === 'string' && HARNESS.test(agent) ? agent : null;
        if (agent != null && !harness) throw new ProviderError(`No coding agent is called "${String(agent).slice(0, 40)}".`, { code: 'actor.task.bad_agent' });
        // A Stop given while the repository was being made: still nothing reached Codes.
        if (stopAsked(signal)) throw await stopped('Stopped before anything was sent to your machine.', { state: 'cancelled', task_id: null, url: `${pages}/run` }, true);
        // A stored call id on the call and its result, so the journal (and the ATIF export) pairs them.
        const startCallId = `codes.task.start:${taskId || 'task'}`;
        await emit({ step: 'tool_call', tool: 'codes.task.start', call_id: startCallId, args: { repo }, input: repo });
        // A Stop given while that step was being written: nothing has been sent, and nothing may be.
        if (stopAsked(signal)) throw await stopped('Stopped before anything was sent to your machine.', { state: 'cancelled', task_id: null, url: `${pages}/run` }, true);
        const { prompt, carried } = promptOf(task, handoffNote, note);
        const sends = Boolean(note) && carried;
        const startBody = { repo, prompt, ...(harness ? { agent: harness } : {}), ...(taskId ? { idempotency_key: String(taskId).slice(0, 128) } : {}) };
        // The start is not cut by the person's Stop: a Stop accepted while it is in flight must still reach the task Codes
        // took, so the start runs to its answer (its own 20 s limit) and the Stop is passed on with the task id it names.
        // A start that never left Actor (its service token could not be had) is `unsent`: Codes cannot have it.
        const start = () => call('POST', '/tasks', subject, { body: startBody }).catch((err) => ({ status: 0, ok: false, data: null, unsent: !!(err && err.unsent) }));
        const took = (r) => !!(r.ok && r.data && r.data.task && TASK_ID.test(String(r.data.task.id)));
        // No answer, a 5xx, or a success whose body was lost or unreadable: Codes may have taken the task.
        const lost = (r) => !r.unsent && (r.status === 0 || r.status >= 500 || (r.ok && !took(r)));
        // From here the start may reach Codes: until an answer settles it, whether the note arrived is not known.
        if (sends) seen.delivery = 'unknown';
        let started = await start();
        let unknown = lost(started);
        // Asked again with the same key, Codes answers the task it already has (200), so this never starts a second one.
        // After a lost reply only the task itself settles it: a throttle, a refusal or another lost reply on the second
        // ask does not prove the first never landed. Without a key there is no second ask at all.
        // Once a Stop is accepted there is no second ask: Codes cannot find a task by its key to stop it, so asking again
        // could only start a task that never existed, after the person said stop. Recovery must not create new work.
        if (unknown && taskId && !stopAsked(signal)) {
            await emit({ step: 'text', text: 'OpenVibe.Codes did not answer. Asking again for the same task (this never starts a second one).' });
            // A Stop given while that step was written: the first ask may have landed (so the task stays not known), but a
            // second ask could make the first machine job after the Stop, so it is not sent.
            if (!stopAsked(signal)) {
                started = await start();
                unknown = !took(started);
            }
        }
        // A start that never left Actor did not send the note; a refusal (4xx) took nothing; a task Codes made now got it.
        // A task Codes answered as already there (created: false, the same Actor task id, e.g. a resumed task) holds the
        // prompt of whichever start made it, an older note or none: that is not proof this note reached Codes.
        if (sends) {
            seen.delivery = unknown ? 'unknown'
                : took(started) ? (started.data.created === false ? 'unknown' : 'delivered')
                    : started.unsent ? 'not_sent'
                        : started.status >= 400 && started.status < 500 ? 'refused' : 'unknown';
        }
        if (unknown) {
            const handoff = { state: 'unknown', task_id: null, url: `${pages}/run` };
            if (stopAsked(signal)) {
                throw await stopped(`Asked to stop, but it is not known whether your machine got the task, so the stop could not be passed on. Check your tasks: ${pages}/run`, handoff);
            }
            // Asking again is a new Actor task, so a new key: it would start a second Codes task if the first one landed.
            throw withHandoff(new ProviderError(`It is not known whether your machine got the task: OpenVibe.Codes did not confirm it. Check your tasks there before you ask again, because asking again starts a new task: ${pages}/run`, { code: 'actor.agent.failed' }), handoff);
        }
        // Codes answered and took nothing: a Stop given meanwhile has nothing to stop.
        if (!took(started) && stopAsked(signal)) throw await stopped('Stopped: OpenVibe.Codes did not take the task, so nothing ran on your machine.', { state: 'cancelled', task_id: null, url: `${pages}/run` }, true);
        if (started.status === 409 && started.data && started.data.code === 'codes.no_project') {
            throw new ProviderError(`Before Actor can send coding work to your machine: add the machine at https://openvibe.link/machines, then start one task yourself at ${pages}/run (it picks the project your tasks run in).`, { code: 'actor.agent.unavailable' });
        }
        if (started.status === 422 && started.data && started.data.code === 'codes.agent_unknown') {
            throw new ProviderError(harnessSetup(harness, pages, started.data.detail), { code: 'actor.agent.unavailable' });
        }
        if (started.unsent) throw new ProviderError('Actor could not sign in to OpenVibe.Codes, so nothing was sent to your machine. Try again in a minute.', { code: 'actor.agent.failed' });
        if (!took(started)) throw new ProviderError(why(started), { code: 'actor.agent.failed' });
        let t = started.data.task;
        await emit({ step: 'tool_result', tool: 'codes.task.start', call_id: startCallId, text: `${LABEL[t.state] || t.state}: ${t.url}` });
        // The same key answered the task Codes already had: nothing new started, Actor follows that one.
        if (started.data.created === false) await emit({ step: 'text', text: 'Following the same coding task on your machine: nothing new was started.' });
        // Wait for the end, inside Actor's own task time: past it, the answer is the task's live page.
        const deadline = now() + Math.max(5_000, (config.taskTimeoutMs || 180_000) - 25_000);
        let shown = t.state;
        let unseen = 0;   // reads in a row Codes did not answer: what it last said may no longer be true
        let stopHandoff = null;
        try {
            // A Stop accepted while the start was in flight skips the follow and goes straight to the cancel below.
            while (!TERMINAL.has(t.state) && now() < deadline && !(signal && signal.aborted)) {
                await sleep(pollMs, signal);
                if (signal && signal.aborted) break;
                const r = await call('GET', `/tasks/${t.id}`, subject, { signal }).catch(() => null);
                if (signal && signal.aborted) break;
                if (r && r.ok && r.data && r.data.id === t.id && r.data.state) { t = r.data; unseen = 0; } else unseen += 1;
                if (t.state !== shown) {
                    shown = t.state;
                    // A terminal state is said by what follows: the answer, or why it stopped. "Finished." came before
                    // "The agents on your machine did not finish" (the owner's screenshot, 2026-11-19).
                    if (!TERMINAL.has(t.state)) await emit({ step: 'text', text: `${LABEL[t.state] || t.state}.` });
                }
            }
        } finally {
            // Only a stop is passed on: Actor restarting ('shutdown') leaves the work running on the machine. A stop is
            // said in one of three ways: confirmed (Codes answers the task cancelled), already ended (it had ended before
            // the stop reached it: nothing was stopped), or asked but not confirmed (asking is not proof the machine stopped).
            if (stopAsked(signal)) {
                let after = null, ended = TERMINAL.has(t.state);
                if (ended) after = t.state;
                else {
                    after = await cancelTask(subject, t.id);
                    ended = TERMINAL.has(after) && after !== 'cancelled';
                }
                const said = ended ? `It had already ended before the stop reached it: ${LABEL[after] || after}. ${t.url}`
                    : after === 'cancelled' ? 'Stopped on your machine.'
                        : `Asked your machine to stop. OpenVibe.Codes has not confirmed it stopped yet: ${t.url}`;
                stopHandoff = { state: TERMINAL.has(after) ? after : 'unknown', task_id: t.id, url: t.url };
                try { await emit({ step: 'text', text: said, ...(after === 'cancelled' && !ended ? {} : { is_error: true }) }); } catch { /* the task is ending */ }
            }
        }
        if (signal && signal.aborted) throw withHandoff(new ProviderError('cancelled', { code: 'actor.task.cancelled' }), stopHandoff || { state: TERMINAL.has(t.state) ? t.state : 'running', task_id: t.id, url: t.url });
        const sources = [t.url];
        if (!TERMINAL.has(t.state) && unseen) {
            return { text: `Not known right now: OpenVibe.Codes has not answered for the last ${unseen === 1 ? 'check' : `${unseen} checks`}. It last said: ${LABEL[t.state] || t.state}. Follow it: [the task on OpenVibe.Codes](${t.url})`, sources, model: 'openvibe-codes', handoff: { state: 'unknown', task_id: t.id, url: t.url } };
        }
        if (!TERMINAL.has(t.state)) {
            return { text: `${LABEL[t.state] || t.state}, and it is not done yet. Follow it live, and see the change when it ends: [the task on OpenVibe.Codes](${t.url})`, sources, model: 'openvibe-codes', handoff: { state: t.state, task_id: t.id, url: t.url } };
        }
        // The task ended without its work: the error says how, and carries the task's own end, so a caller links it and
        // never calls a task stopped on the machine (cancelled there) a failure to hand to someone else.
        const ended = (state) => ({ state, task_id: t.id, url: t.url });
        if (t.state === 'expired') throw withHandoff(new ProviderError(`No machine of yours took the task in time. Is it online at https://openvibe.link/machines, with the Codes job runner (install it with --worker)? The task: ${t.url}`, { code: 'actor.agent.failed' }), ended('expired'));
        const failure = t.state !== 'succeeded' ? (t.error || '') : (!t.result || !t.result.ok ? ((t.result && t.result.error) || '') : null);
        if (failure != null) {
            // Codes said succeeded but the agents did not finish the work: that is a failed hand-off, not a finished one.
            const end = ended(t.state === 'succeeded' ? 'failed' : t.state);
            // The machine could not run the named harness (an old runner, a missing CLI or sign-in): say how to set
            // it up instead of repeating the runner's words.
            if (harness && NOT_AVAILABLE.test(failure)) throw withHandoff(new ProviderError(harnessSetup(harness, pages, failure), { code: 'actor.agent.unavailable' }), end);
            if (t.state !== 'succeeded') throw withHandoff(new ProviderError(`The task ${t.state === 'cancelled' ? 'was cancelled' : 'failed'}${t.error ? `: ${t.error}` : ''}. ${t.url}`, { code: 'actor.agent.failed' }), end);
            throw withHandoff(new ProviderError(`The agents on your machine did not finish${t.result && t.result.error ? `: ${t.result.error}` : ''}. ${t.url}`, { code: 'actor.agent.failed' }), end);
        }
        let text = answerOf(t);
        if (config.codesSessionBridge === true) {
            const page = await sessionPage(t.id, subject, signal).catch(() => null);
            const lines = sessionEventsOf(page, t.id);
            for (const line of lines) {
                // A session tool call and its result share the Codes body id: it becomes the stored call id, so the
                // journal pairs them. Lines that are not a call's result (narration, the end) are not results at all.
                const id = typeof line.body.id === 'string' && line.body.id && line.body.id.length <= 200 ? line.body.id : null;
                const shown = JSON.stringify(line.body).slice(0, 3000);
                if (line.kind === 'tool') {
                    const args = line.body.input && typeof line.body.input === 'object' && !Array.isArray(line.body.input) ? line.body.input : {};
                    await emit({ step: 'tool_call', tool: `codes.session.${line.kind}`, ...(id ? { call_id: id } : {}), args, input: shown });
                } else if (line.kind === 'tool_result') {
                    await emit({ step: 'tool_result', tool: `codes.session.${line.kind}`, ...(id ? { call_id: id } : {}), text: shown, ...(line.body.ok === false ? { is_error: true } : {}) });
                } else {
                    // A status line, not an answer (a text step would stand in for the answer).
                    await emit({ step: 'plan', text: typeof line.body.text === 'string' && line.body.text.trim() ? line.body.text.trim().slice(0, 3000) : shown });
                }
            }
            const done = [...lines].reverse().find(line => line.kind === 'done' && line.body.ok === true);
            if (done && typeof done.body.text === 'string' && done.body.text.trim()) text += `\n\nCodes session result: ${done.body.text.trim().slice(0, 4000)}`;
        }
        return { text, sources, model: (t.result.agents || [])[0] || 'openvibe-codes', handoff: { state: 'succeeded', task_id: t.id, url: t.url } };
    }

    // call: the same service token for the person, for the other /api/v1 routes a tool reaches (spare_usage).
    return { enabled, adapter, call, stop, look };
}

module.exports = { REPO, createCodes, repoIn, answerOf, promptWith, promptOf, noteRoom, personOf, sessionEventsOf, harnessSetup };
