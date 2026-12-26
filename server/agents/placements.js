'use strict';
/**
 * The typed placements a desk run can go on (plan 129; Agent Systems plan 12-13 §3, "Window kinds"): browser, app,
 * desktop, attach, terminal, api and remote. The person picks one when they resume or fork a paused or interrupted
 * desk run (pages.js, /tasks/:id/pick-up). A placement only narrows what the run may do: it never adds a tool the run
 * did not have, and the two that need another product first (attach: consent per app on the person's own desktop;
 * remote: a federated instance) are listed but cannot be picked yet.
 *
 *   list(allowed)        → [{ kind, label, says, ready, why }] in the plan's order, for the tools this run had
 *   instruction(kind)    → the line the continued run gets for it (data the person chose, not a model's)
 *   drops(kind)          → the tool names the continued run loses on it
 *   label(kind)          → its plain name
 *   lastDeskKind(events) → 'browser' | 'desktop' | null: the kind of the last desk the run started
 */

// Every tool that reaches the person's computers goes on one of these lists (test/desk-pickup.test.js reads each
// tool module and fails when one that calls the computer service is missing): a placement that leaves the computer,
// or its screen, out must not keep a tool that still reaches it.
// The desk tools work on a screen or its browser: the desk itself, a sign-in filled in its browser (locker_fill_login),
// a key read off its page (setup_save_key), the person showing a task on it (learn_from_person).
const DESK_TOOLS = ['computer_desk', 'computer_screen', 'computer_input', 'computer_browser', 'computer_page_check', 'hand_to_person',
    'learn_from_person', 'setup_save_key', 'locker_fill_login'];
// muse_run runs an agentic coding step on the person's computer, as the person: it is not one of the terminal's
// three plain tools (computer_run, computer_read, computer_write), so a terminal loses it as well as "no computer".
const AGENT_TOOLS = ['muse_run'];
// computer_copy_file (plan 129, ACTOR_COMPUTER_FILE_COPY) writes a file on another of the person's computers: it is
// not one of the terminal's three plain tools either, so a terminal drops it as well as "no computer".
const COPY_TOOLS = ['computer_copy_file'];
const COMPUTER_TOOLS = ['list_my_computers', 'computer_list', 'computer_read', 'computer_run', 'computer_write', ...AGENT_TOOLS, ...COPY_TOOLS, ...DESK_TOOLS];

const KINDS = [
    { kind: 'browser', label: 'A browser', says: 'One browser of its own on a desk.', needs: 'computer_desk' },
    { kind: 'app', label: 'Apps', says: 'Real apps on a desk of its own.', needs: 'computer_run' },
    { kind: 'desktop', label: 'A whole desktop', says: 'A full screen of its own.', needs: 'computer_desk' },
    { kind: 'attach', label: 'An app you have open', says: 'A window already open on your screen, if you say yes for that app.', later: true },
    { kind: 'terminal', label: 'A terminal', says: 'Programs on your computer. No screen.', needs: 'computer_run' },
    { kind: 'api', label: 'No computer', says: 'Tools and web services only.' },
    { kind: 'remote', label: 'Another agent\'s computer', says: 'An agent elsewhere does the work for it.', later: true },
];
const BY_KIND = new Map(KINDS.map((k) => [k.kind, k]));

const INSTRUCTION = {
    browser: 'The person chose to go on in a browser: start your desk with computer_desk start and kind "browser", then use desk "private" on the screen, input and browser tools. Do not start a whole desktop.',
    app: 'The person chose to go on in real apps: start your desk with computer_desk start and kind "desktop", open the app with computer_run, desk "private" and detach true, and use it with computer_screen and computer_input.',
    desktop: 'The person chose to go on on a whole desktop: start your desk with computer_desk start and kind "desktop", then use desk "private" on the screen, input and browser tools.',
    terminal: 'The person chose to go on in a terminal only: use computer_run, computer_read and computer_write. There is no desk or screen in this run.',
    api: 'The person chose to go on with no computer: use the tools and web services you have. There is no computer, desk or screen in this run.',
};

const DROPS = {
    browser: [], app: [], desktop: [],
    terminal: [...AGENT_TOOLS, ...COPY_TOOLS, ...DESK_TOOLS],
    api: COMPUTER_TOOLS,
};

/** The placements for a run that had these tools: each one ready, or not, with the reason in plain words. */
function list(allowed) {
    const has = new Set(Array.isArray(allowed) ? allowed : []);
    return KINDS.map(({ kind, label, says, needs, later }) => {
        if (later) return { kind, label, says, ready: false, why: 'Not here yet.' };
        if (needs && !has.has(needs)) return { kind, label, says, ready: false, why: 'This run had no computer for it.' };
        return { kind, label, says, ready: true, why: null };
    });
}

const instruction = (kind) => INSTRUCTION[kind] || null;
const drops = (kind) => DROPS[kind] || [];
const label = (kind) => (BY_KIND.get(kind) || {}).label || null;
const known = (kind) => BY_KIND.has(kind);

/** The kind of the last desk this run started, from its own computer_desk results (never a model's words). */
function lastDeskKind(events) {
    let kind = null;
    for (const e of events || []) {
        if (!e || e.step !== 'tool_result' || e.tool !== 'computer_desk' || e.is_error) continue;
        const t = String(e.text || '');
        if (!/"running":true/.test(t)) continue;
        kind = (/"kind":"(browser|desktop)"/.exec(t) || [])[1] || 'desktop';
    }
    return kind;
}

module.exports = { list, instruction, drops, label, known, lastDeskKind, KINDS: KINDS.map((k) => k.kind) };
