'use strict';

/**
 * Which acting tool steps must see the approval gate first (plan §12 A-2, plan HO1). The gate itself is the
 * engine's: levels.classify + levels.decide, then a row on /me/approvals. This module only says what
 * a tool call is — its kind (agents/kinds.js), its act ('edit' or 'act'), an always-ask category when the call
 * names one, the exact target it would touch — and keeps a secret out of the approval card and the payload.
 *
 * A tool that only reads or writes Actor's own working state (a file or chart of the task, a memory
 * note) returns null: reading the agent's own files never asks. The generic OpenVibe.Tools call is
 * gated only when the tool it runs is a consequential one, so a DNS lookup stays a lookup.
 *
 *   stepFor(name, input) → { act, kind, category?, summary, target, payload, recipientKnown? } | null
 */

const levels = require('./levels');
const kinds = require('./kinds');

const SECRET_KEYS = new Set(['password', 'passwd', 'passcode', 'secret', 'token', 'api_key', 'apikey', 'apiKey', 'access_token', 'refresh_token', 'private_key', 'card_number', 'cvv', 'cvc']);
const DELETE_CMD = /^(?:rm|rmdir|del|erase|shred|truncate|unlink|srm|rd)$/i;
const PASSWORD_FIELD = /\b(password|passwd|passphrase|passcode|otp|2fa|two-factor|secret|token|api.?key|card.?number|cvv|cvc|security.?code)\b/i;

const text = (v, n = 200) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const quoted = (v, n = 120) => (v ? `"${text(v, n)}"` : '');

/** A copy of the input with credentials removed (a card or a password never reaches the approvals table). */
function safeInput(input, { removeText = false } = {}) {
    const out = {};
    for (const [k, v] of Object.entries(input && typeof input === 'object' ? input : {})) {
        if (SECRET_KEYS.has(k)) out[k] = '[redacted]';
        else if (removeText && k === 'text') out[k] = '[redacted]';
        // Persisted evidence (removeText) keeps metadata only: no prompt/instruction text, and a command line
        // shows its program and arg count, never a secret riding in an argument. Execution input is untouched.
        else if (removeText && (k === 'prompt' || k === 'instruction')) out[k] = '[not shown]';
        else if (removeText && k === 'argv' && Array.isArray(v)) out[k] = v.length > 1 ? [text(v[0], 120), `(+${v.length - 1} more args)`] : v.map((x) => text(x, 120));
        else if (k === 'files' && Array.isArray(v)) out[k] = v.slice(0, 20).map((f) => ({ path: text(f && f.path, 80), content: '[not shown]' }));
        else if (k === 'content' || k === 'text') out[k] = k === 'content' ? '[not shown]' : text(v, 300);
        else if (typeof v === 'string') out[k] = text(v, 300);
        else if (Array.isArray(v)) out[k] = v.slice(0, 30).map((x) => (typeof x === 'string' ? text(x, 120) : x));
        else out[k] = v;
    }
    return out;
}

// Day approval details cross the browser, journal and resumed model. Project a fixed label
// and bounded counts only; the original arguments still determine the approval and execution.
const DAY_ACTION_LABELS = Object.freeze({
    computer_run: 'Run a command on your computer', muse_run: 'Run a Muse Code step on your computer',
    computer_browser: 'Use the browser on your computer', computer_input: 'Use the keyboard or pointer',
    computer_desk: 'Set up or change the Actor’s desk', computer_write: 'Write a file on your computer',
    codes_task: 'Start a coding task on your computer', hand_to_person: 'Ask you to use the Actor’s screen',
    computer_screen: 'Look at the Actor’s screen', computer_read: 'Read a file', computer_list: 'List files',
    list_my_computers: 'List available computers', ask_person: 'Ask you a question',
});
function dayAction(name, args = {}) {
    const label = Object.hasOwn(DAY_ACTION_LABELS, name) ? DAY_ACTION_LABELS[name] : 'Run a step that needs your approval';
    return { label, ...(name === 'computer_run' && Array.isArray(args?.argv) ? { arguments: Math.min(args.argv.length, 1000) } : {}) };
}
function dayEvidence(record) {
    if (!record || typeof record !== 'object' || !Object.values(DAY_ACTION_LABELS).includes(record.label)
        && record.label !== 'Run a step that needs your approval') return null;
    return { label: record.label, ...(Number.isInteger(record.arguments) && record.arguments >= 0 && record.arguments <= 1000 ? { arguments: record.arguments } : {}) };
}
const dayToolInput = (name, args) => Object.hasOwn(DAY_ACTION_LABELS, name) ? dayAction(name, args) : args;

function dayToolEvent(event) {
    if (!Object.hasOwn(DAY_ACTION_LABELS, event.tool)) return event;
    const { args, input, text, full_output, ui_sources, ...fixed } = event;
    const evidence = dayAction(event.tool, args);
    if (event.step === 'tool_call') return { ...fixed, args: evidence, input: evidence.label };
    if (event.step === 'tool_result') return { ...fixed, text: event.is_error ? 'That step could not finish.' : 'Finished this step.' };
    return event;
}

const commandOf = (argv) => (Array.isArray(argv) ? argv.map((a) => text(a, 120)) : []);

/** Does this argv delete files (rm, del, shred, truncate, unlink, …)? */
function deletes(argv) {
    const parts = commandOf(argv);
    return parts.some((a, i) => DELETE_CMD.test(a) || (i > 0 && /\b(?:rm|del|erase|shred|truncate|unlink)\b/i.test(a)));
}

// HO1: a standing permission is matched on the step's target string, so a target names the step exactly: argv words
// are quoted when they hold anything but plain characters (two different commands never read the same), nothing is
// cut and no whitespace is folded. A step that cannot be named within allows.MAX_TARGET has no target, and so can
// never be always allowed.
const word = (w) => (/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(w) ? w : JSON.stringify(w));
const raw = (v) => (typeof v === 'string' ? v : '');
const machineWord = (a) => (raw(a.machine) && a.machine !== 'any' ? word(a.machine) : 'your computer');
const MAX_TARGET = 200;
const exactTarget = (t) => (typeof t === 'string' && t.length > 0 && t.length <= MAX_TARGET && !/[\u0000-\u001f\u007f]/.test(t) ? t : null);
function runTarget(a) {
    if (!Array.isArray(a.argv) || !a.argv.length || !a.argv.every((x) => typeof x === 'string')) return null;
    return exactTarget(`${a.argv.map(word).join(' ')}${raw(a.cwd) ? ` in ${word(a.cwd)}` : ''} on ${machineWord(a)}`);
}
// What repeats and when, both, exactly: allowing a schedule must not allow whatever task rides on it.
function routineTarget(a) {
    const what = raw(a.task) || raw(a.request);
    const when = raw(a.cron) ? `cron ${word(a.cron)}${raw(a.timezone) ? ` ${word(a.timezone)}` : ''}`
        : (a.event && raw(a.event.pattern) ? `when ${word(a.event.pattern)}`
            : (a.mention && Array.isArray(a.mention.phrases) ? `mention ${JSON.stringify(a.mention.phrases)} ${word(a.mention.match || 'any')}` : ''));
    return what && when ? exactTarget(`${JSON.stringify(what)} ${when}`) : null;
}
/** The target of a coding task in one repository (the engine's own Codes gate uses it too). */
const repoTarget = (repo) => (raw(repo) ? exactTarget(`repo ${word(repo)}`) : null);
// Where a post or a publish lands, when the tool's input names it: the target is the tool and that place.
const DESTINATION_KEYS = ['site', 'host', 'url', 'channel', 'room', 'space_id', 'blog', 'board', 'community'];
function destinationOf(input) {
    const o = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    for (const k of DESTINATION_KEYS) if (typeof o[k] === 'string' && o[k]) return `${k} ${word(o[k])}`;
    return null;
}

// The kinds an OpenVibe.Tools tool may be, by its id. The first match wins, so the order is the order of
// the trust: an install is an install, even when its name also says "post".
const TOOL_KINDS = [
    [/^(install|installer|connector|connect|skill|skills)$/, 'install'],
    [/^(pay|payment|payments|purchase|buy|checkout|charge|refund|transfer|wallet|vibes|vibe|balance|invoice|subscription|money|spend|topup)$/, 'money'],
    [/^(publish|publisher)$/, 'publish'],
    [/^(send|sender|email|mail|message|dm|notify|sms|telegram|discord|whatsapp)$/, 'send'],
    [/^(post|comment|reply|share)$/, 'post'],
];

/** The kind of an OpenVibe.Tools tool by its id, or null when the tool is a plain lookup. */
function toolKind(tool) {
    const words = String(tool || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (const [re, kind] of TOOL_KINDS) if (words.some((w) => re.test(w))) return kind;
    return null;
}

function stepFor(name, input) {
    const a = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    switch (name) {
        // These tools create their own fresh answer request, regardless of the agent's action level.
        case 'ask_photo':
        case 'ask_location':
            return null;
        case 'notify_phone':
            return { act: 'act', kind: 'device.notify', summary: `Notify your phone: ${text(a.title, 100)}`,
                target: null, payload: safeInput({ title: a.title, text: a.text }) };
        // ── A person's computer (the old runtime and the modular tools share these names) ──
        case 'computer_run': {
            const argv = commandOf(a.argv);
            const line = argv.join(' ');
            return {
                act: 'act',
                kind: 'computer.run',
                ...(deletes(argv) ? { category: 'delete' } : {}),
                summary: `Run ${quoted(line, 220) || 'a program'} on your computer`,
                target: runTarget(a),
                payload: safeInput({ machine: a.machine, argv, cwd: a.cwd, desk: a.desk }),
            };
        }
        case 'computer_write': {
            const path = text(a.path, 300);
            return {
                act: 'edit',
                kind: 'computer.write',
                summary: `Write ${quoted(path, 220) || 'a file'} on your computer (${text(a.mode, 20) || 'create'})`,
                target: raw(a.path) ? exactTarget(`${word(raw(a.mode) || 'create')} ${word(a.path)} on ${machineWord(a)}`) : null,
                payload: safeInput({ machine: a.machine, path, mode: a.mode, text: a.text }, { removeText: true }),
            };
        }
        case 'computer_copy_file': {
            // Plan 129: a write on the other computer, approved like computer_write; one exact copy may be always allowed.
            const from = raw(a.from) ? word(a.from) : 'your computer';
            const to = raw(a.to) ? word(a.to) : 'your other computer';
            return {
                act: 'edit',
                kind: 'computer.write',
                summary: `Copy ${quoted(a.from_path, 100) || 'a file'} to ${quoted(a.to_path, 100) || 'a new file'} on ${raw(a.to) && a.to === a.from ? 'the same computer' : 'another of your computers'}`,
                target: raw(a.from_path) && raw(a.to_path) ? exactTarget(`copy ${word(a.from_path)} on ${from} to ${word(a.to_path)} on ${to}`) : null,
                payload: safeInput({ from: a.from, from_path: text(a.from_path, 300), to: a.to, to_path: text(a.to_path, 300) }),
            };
        }
        case 'computer_input': {
            const action = text(a.action, 20) || 'act';
            const password = PASSWORD_FIELD.test(text(a.keys, 80));
            return {
                act: 'act',
                kind: 'computer.input',
                ...(password ? { category: 'password' } : {}),
                summary: action === 'type' ? 'Type on your computer' : `Use ${action || 'the mouse or keyboard'} on your computer`,
                // Typing and clicking reach anything on the screen, a terminal included: never always allowed.
                target: null,
                payload: safeInput({ machine: a.machine, action, x: a.x, y: a.y, keys: a.keys, text: a.text }, { removeText: action === 'type' }),
            };
        }
        case 'computer_browser': {
            const action = text(a.action, 20) || 'open';
            if (action === 'read' || action === 'close') return null;   // reading and closing never wait
            const target = action === 'fill' ? text(a.selector || a.ref, 220) : text(a.text || a.selector || a.ref || a.url, 220);
            const password = PASSWORD_FIELD.test(`${text(a.selector, 120)} ${text(a.ref, 120)}`);
            const summary = action === 'open' ? `Open ${quoted(a.url, 220)} in your browser`
                : action === 'fill' ? `Fill ${quoted(target, 180) || 'a field'} in your browser`
                    : action === 'click' ? `Click ${quoted(target, 180) || 'an element'} in your browser`
                        : `${text(a.action, 20) || 'Use'} the browser on your computer`;
            return {
                act: 'act',
                kind: 'computer.browser',
                ...(password ? { category: 'password' } : {}),
                summary,
                // Only opening one exact address may be always allowed: a click or a fill acts on whatever page is open.
                target: action === 'open' && raw(a.url) ? exactTarget(`open ${word(a.url)} on ${machineWord(a)}`) : null,
                payload: safeInput({ machine: a.machine, action, url: a.url, ref: a.ref, selector: a.selector, text: a.text, key: a.key, desk: a.desk }, { removeText: action === 'fill' }),
            };
        }
        case 'computer_page_check': {
            // Plan §AD.25: it opens one page in the agent's browser and draws it at a few widths: approved like opening it,
            // and one exact address may be always allowed.
            const widths = Array.isArray(a.widths) && a.widths.length ? a.widths.slice(0, 3).join(' and ') : '390 and 1280';
            return {
                act: 'act',
                kind: 'computer.browser',
                summary: `Check ${quoted(a.url, 200)} at ${widths} px in your browser`,
                target: raw(a.url) ? exactTarget(`check ${word(a.url)} on ${machineWord(a)}`) : null,
                payload: safeInput({ machine: a.machine, url: a.url, widths: a.widths, themes: a.themes, desk: a.desk }),
            };
        }
        case 'setup_save_key':
            // Plan §AB.44: the key the person granted this task, saved into the one Setup row they chose; never shown.
            return {
                act: 'act',
                kind: 'setup.key',
                summary: 'Save the new key in your OpenVibe Setup',
                target: exactTarget('save the key you asked me to set up'),
                payload: safeInput({ machine: a.machine, desk: a.desk }),
            };
        case 'computer_desk': {
            const action = text(a.action, 20) || 'status';
            if (action === 'status') return null;
            return {
                act: 'act',
                kind: 'computer.desk',
                summary: `${action === 'start' ? 'Start' : 'Stop'} your agent's desk${a.machine && a.machine !== 'any' ? ` on ${text(a.machine, 80)}` : ''}`,
                target: exactTarget(`${action === 'start' ? 'start' : 'stop'} the desk on ${machineWord(a)}`),
                payload: safeInput({ machine: a.machine, action, kind: a.kind, width: a.width, height: a.height }),
            };
        }
        case 'robot_steps':
            return {
                act: 'act',
                kind: 'robot.move',
                summary: `Move your robot ${text(a.robot, 80)}: ${quoted(commandOf(a.steps).join(', '), 220)}`,
                target: raw(a.robot) ? exactTarget(`robot ${word(a.robot)}`) : null,
                payload: safeInput({ robot: a.robot, steps: a.steps }),
            };

        // ── OpenVibe.Git: the person's own repositories (plan §AD.10 step 1) ──
        case 'git_repo_create':
            return {
                act: 'act',
                kind: 'code',
                summary: `Create the repository ${quoted(a.name, 80)} on OpenVibe.Git${a.private ? ' (private)' : ''}`,
                target: raw(a.name) ? exactTarget(`new repository ${word(a.name)}`) : null,
                payload: safeInput({ name: a.name, description: a.description, private: a.private, starter: a.starter }),
            };
        case 'git_files_write':
            return {
                act: 'edit',
                kind: 'code',
                summary: `Commit ${Array.isArray(a.files) ? Math.min(a.files.length, 200) : 0} file(s) to ${text(a.repo, 120)}${a.branch ? ` on ${text(a.branch, 80)}` : ''}: ${quoted(a.message, 160)}`,
                target: raw(a.repo) ? exactTarget(`repository ${word(a.repo)}${a.branch ? ` branch ${word(a.branch)}` : ''}`) : null,
                payload: safeInput({ repo: a.repo, branch: a.branch, base: a.base, message: a.message, files: a.files }),
            };
        case 'space_site_from_repo':
            return {
                act: 'act',
                kind: 'publish',
                summary: `Put ${text(a.repo, 120)} on the web as a website${a.folder ? ` (its ${text(a.folder, 60)} folder)` : ''}; each push arrives as a preview you make live`,
                target: raw(a.repo) ? exactTarget(`website from ${word(a.repo)}`) : null,
                payload: safeInput({ repo: a.repo, branch: a.branch, folder: a.folder, name: a.name }),
            };
        case 'git_change_open':
            return {
                act: 'act',
                kind: 'code',
                summary: `Open a change on ${text(a.repo, 120)} from ${text(a.head, 80)} into ${text(a.base, 80)}: ${quoted(a.title, 160)}`,
                target: raw(a.repo) ? exactTarget(`changes of ${word(a.repo)}`) : null,
                payload: safeInput({ repo: a.repo, head: a.head, base: a.base, title: a.title, body: a.body }),
            };

        // ── OpenVibe.Space: the person's own spaces ──
        case 'space_create':
            return {
                act: 'act',
                kind: 'space',
                summary: `Create a space${a.name ? ` ${quoted(a.name, 80)}` : ''} on OpenVibe.Space`,
                target: raw(a.name) ? exactTarget(`new space ${word(a.name)}`) : null,
                payload: safeInput({ name: a.name, description: a.description }),
            };
        case 'space_files_write':
            return {
                act: 'edit',
                kind: 'space',
                summary: `Write ${Array.isArray(a.files) ? Math.min(a.files.length, 20) : 0} file(s) in your space ${text(a.space_id, 64)}`,
                target: raw(a.space_id) ? exactTarget(`files of space ${word(a.space_id)}`) : null,
                payload: safeInput({ space_id: a.space_id, files: a.files }),
            };
        case 'space_publish':
            return {
                act: 'act',
                kind: 'publish',
                summary: `Publish your space ${text(a.space_id, 64)} on the open web`,
                target: raw(a.space_id) ? exactTarget(`publish space ${word(a.space_id)}`) : null,
                payload: safeInput({ space_id: a.space_id }),
            };

        // ── The person's drive and the shared nodes (plan §Z.6, job 2) ──
        case 'files_save': {
            const folder = ['Agent'].concat(String(a.path || '').split(/[\\/]/).map((p) => p.trim()).filter((p) => p && p !== '.' && p !== '..')).join('/');
            return {
                act: 'edit',
                kind: 'files.save',
                summary: `Save ${quoted(a.name, 80)} in your OpenVibe.Download drive, in ${text(folder, 120)}`,
                target: exactTarget(`save in ${folder}`),
                payload: safeInput({ path: folder, name: a.name, ...(a.artifact_id ? { artifact_id: a.artifact_id } : {}) }),
            };
        }
        case 'shared_node_check': {
            const repo = text(a.repo, 300);
            return {
                act: 'act',
                kind: 'run.check',
                summary: `Run the checks of ${repo || 'a repository'}${a.ref ? ` at ${text(a.ref, 80)}` : ''} on a shared node`,
                target: repoTarget(a.repo),
                payload: safeInput({ repo, ref: a.ref, ...(a.workflow ? { workflow: a.workflow } : {}), ...(a.job ? { job: a.job } : {}) }),
            };
        }

        // ── Coding on the person's machine ──
        case 'codes_task': {
            const repo = text(a.repo, 300);
            const agent = text(a.agent, 40);
            return {
                act: 'edit',
                kind: 'codes.task',
                summary: `Start a coding task on your machine${repo ? ` in ${repo}` : ''}${agent ? ` (${agent})` : ''}`,
                target: repoTarget(a.repo),
                payload: safeInput({ instruction: a.instruction, repo, ...(a.agent ? { agent: a.agent } : {}) }),
            };
        }
        // Spare usage (plan §AD.37): reading what the agents have left never asks; changing the list (what it holds starts
        // tasks on the person's machines when a plan is about to reset) is an edit, asked at the agent's level.
        case 'spare_usage': {
            const action = text(a.action, 20) || 'show';
            if (action === 'show') return null;
            const repo = text(a.repo, 300);
            return {
                act: 'edit',
                kind: 'codes.spare',
                summary: action === 'add' ? (a.loop ? `Add the ${text(a.loop, 20)} loop to your spare-usage list${repo ? ` for ${repo}` : ''}` : `Put a coding task on your spare-usage list${repo ? ` (${repo})` : ''}`) : action === 'turn_on' ? 'Turn your spare-usage list on' : 'Turn your spare-usage list off',
                target: repo ? repoTarget(a.repo) : 'codes:spare',
                payload: safeInput({ action, ...(a.prompt ? { prompt: a.prompt } : {}), ...(a.loop ? { loop: a.loop } : {}), ...(repo ? { repo } : {}), ...(a.agent ? { agent: a.agent } : {}) }),
            };
        }
        case 'muse_run': {
            // One agentic step through Muse Code on the person's computer: the approval names the instruction
            // exactly (like a routine's task), so allowing it always covers that instruction on that machine only.
            const prompt = text(a.prompt, 300);
            return {
                act: 'act',
                kind: 'computer.run',
                summary: `Run Muse Code on your computer: ${quoted(prompt, 220) || 'a step'}`,
                target: typeof a.prompt === 'string' && a.prompt
                    ? exactTarget(`muse ${word(a.prompt)}${raw(a.cwd) ? ` in ${word(a.cwd)}` : ''} on ${machineWord(a)}`)
                    : null,
                payload: safeInput({ machine: a.machine, prompt: a.prompt, cwd: a.cwd, model: a.model, effort: a.effort, desk: a.desk }),
            };
        }

        // ── The person's own OpenVibe apps through Connect (my_apps_run, plan §L.2) ──
        // Connect decides each call by the grants the person gave Actor on their Apps page (a read grant reaches only
        // read-only tools) and asks the person itself before a send, a delete or a pay. Actor asks first too when the
        // script touches the always-ask floor (money, a password, a deletion, a new recipient); a plain read never asks.
        case 'my_apps_run': {
            const code = typeof a.code === 'string' ? a.code : '';
            const first = text(code.split('\n').find((l) => l.trim()) || '', 160);
            const summary = `Use your OpenVibe apps: ${quoted(first, 160) || 'a script'}`;
            // Tool names are identifiers (github_issue_delete, sendMail): read them as words.
            const words = code.slice(0, 4000).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.$]/g, ' ');
            const categories = levels.classify({ summary: words, payload: null });
            if (!categories.length) return null;
            return { act: 'act', kind: 'actor.action', category: categories[0], summary, target: null, payload: safeInput({ code: code.slice(0, 2000) }) };
        }

        // ── A generic OpenVibe.Tools tool: a lookup stays a lookup, a consequential one asks ──
        case 'run_tool': {
            const tool = text(a.tool, 80);
            const summary = `Run the OpenVibe.Tools tool ${tool}`;
            const kind = toolKind(tool);
            const categories = levels.classify({ summary, payload: a.input });
            if (!kind) {
                // A tool whose name says nothing may still be a payment or a deletion: the floor decides.
                if (!categories.length) return null;
                return { act: 'act', kind: 'actor.action', category: categories[0], summary, target: null, payload: safeInput(a.input) };
            }
            // Spending is the floor whatever the words say. A post or a publish may be allowed for one tool and one
            // place its input names; a send or an install never (kinds.NEVER_ALWAYS), so they carry no target.
            const floorCategory = kind === 'money' ? 'money' : categories[0];
            const dest = (kind === 'post' || kind === 'publish') ? destinationOf(a.input) : null;
            return {
                act: 'act', kind, ...(floorCategory ? { category: floorCategory } : {}), summary,
                target: dest && raw(a.tool) ? exactTarget(`${word(a.tool)} to ${dest}`) : null,
                payload: safeInput(a.input),
            };
        }

        // ── A routine: it keeps running after this turn, so the card says what and when in plain words ──
        case 'schedule_trigger': {
            const what = text(a.task || a.request, 160);
            const goal = a.goal && typeof a.goal === 'object' && a.goal.done_test ? text(a.goal.done_test, 200) : null;
            const when = a.cron ? `${text(a.cron, 40)}${a.timezone ? `, ${text(a.timezone, 40)}` : ''}`
                : (a.event && a.event.pattern ? `when ${text(a.event.pattern, 80)} happens`
                    : (a.mention && Array.isArray(a.mention.phrases) ? `when you mention ${a.mention.phrases.map((p) => text(p, 80)).join(a.mention.match === 'all' ? ' and ' : ' or ')}` : ''));
            return {
                act: 'act',
                kind: 'routine',
                summary: goal
                    ? `Keep working${when ? ` (${when})` : ''} until ${quoted(goal, 200)}, then stop: ${quoted(what, 160) || 'the goal you asked for'}`
                    : `Set up a task that repeats${when ? ` (${when})` : ''}: ${quoted(what, 160) || 'the one you asked for'}`,
                // What repeats and when, both: allowing a schedule must not allow whatever task rides on it.
                target: routineTarget(a),
                payload: safeInput({ request: a.request, task: a.task, cron: a.cron, timezone: a.timezone, event: a.event, mention: a.mention, words: a.words, expires_at: a.expires_at, agent_id: a.agent_id, goal: a.goal, notify: a.notify }),
            };
        }

        // ── A web watch: one search a day, the person told of what is new; it keeps running, so it is a routine ──
        case 'watch_web': {
            const q = text(a.query, 160);
            return {
                act: 'act',
                kind: 'routine',
                summary: `Watch the web every day for ${quoted(q, 160) || 'the words you gave'} and tell you about new results`,
                target: `watch:${q.toLowerCase()}`,
                payload: safeInput({ query: a.query, name: a.name }),
            };
        }

        // ── Money: a tip to a creator, with the person's own Vibes (plan HO7) ──
        case 'spend_vibes': {
            const to = text(a.to, 120);
            const amount = Number(a.amount);
            const reason = text(a.reason, 300);
            const vibes = Number.isInteger(amount) && amount > 0 ? amount : 0;
            return {
                act: 'act',
                kind: 'money',
                // The floor: money always asks, at every level, and is never always allowed (agents/kinds.js).
                category: 'money',
                // The marker that says this money is a tip (plan HO7) and not some other money step: only a tip is
                // prepared, capped and paid at the person's approval.
                spend: true,
                summary: `Tip ${vibes} Vibes to ${to || 'a creator'}${reason ? `: ${reason}` : ''}`,
                target: to ? exactTarget(`tip ${vibes} Vibes to ${word(to)}`) : null,
                payload: { to, amount: vibes, reason },
            };
        }

        // ── Actor's own working state: never asks ──
        case 'make_file':
        case 'make_chart':
        case 'remember':
        case 'hand_to_person':
        case 'learn_from_person':   // a lesson the person started (Teach, plan §AD.33): it only watches them
        case 'learn_from_words':    // a lesson told in words: it writes a draft the person keeps or not
        case 'wait_for':
            return null;

        // A connector (MCP/A2A) tool this Actor does not know: its acts:true says it may change something.
        default:
            return {
                act: 'act',
                kind: 'actor.action',
                summary: `Use ${text(name, 80)}`,
                target: exactTarget(`tool ${word(String(name || ''))}`),
                payload: safeInput(a),
            };
    }
}

module.exports = { dayAction, dayEvidence, dayToolEvent, dayToolInput, stepFor, deletes, safeInput, SECRET_KEYS, PASSWORD_FIELD, toolKind, TOOL_KINDS, repoTarget, runTarget };
