'use strict';

/**
 * Desk tool details on demand (plan 255). With ACTOR_DESK_TOOLS_COMPACT=1 (off by default), the model is offered the
 * person's computer tools (computer_*) as one short line each, without their long input schemas, plus one tool,
 * tool_details, that loads a single tool's full input, its permission rules and what is kept, just before it is used.
 * Most tasks never touch a computer, so they stop paying for those schemas on every turn.
 *
 * The permission rules are not labels typed here: they are read from the code that enforces them. The approval gate's
 * answer for each action comes from agents/actions.js stepFor (what the registry asks before an acting call), "always
 * allow" from agents/kinds.js, the always-ask floor from agents/levels.js, and this run's own settings and rules from
 * runtime/run-policy.js. Only what is kept, and the level the person sets on the machine (enforced by OpenVibe.Bot and
 * the Link, not here), are words.
 *
 * The older runtime (agents/tools.js, the openvibe-runtime adapter) offers the same computer tools as plain function
 * definitions; fromDefinition gives them the registry's shape, so both paths show the same short lines, and each shows
 * the answers of its own gate.
 *
 *   compactOn(ctx) · isDeskTool(name) · shortEntry(tool) · fromDefinition(def) · DEFINITION · describe(tool, ctx)
 */

const { stepFor } = require('../agents/actions');
const kinds = require('../agents/kinds');
const levels = require('../agents/levels');
const runPolicy = require('./run-policy');
const { RETENTION_DAYS } = require('../tasks/store');

const NAME = 'tool_details';
const LOAD = ` Call ${NAME} first for its input, its permission rules and what is kept.`;

/** One line each: what the tool is for, never how to call it (that is what tool_details answers). */
const SHORT = {
    computer_list: 'List a folder on one of the person\'s computers.',
    computer_read: 'Read a text file on one of the person\'s computers.',
    computer_run: 'Run a program (argv, never a shell line) on one of the person\'s computers, or on your own desk there.',
    computer_write: 'Write a text file on one of the person\'s computers.',
    computer_screen: 'Ask a vision model a question about a computer\'s screen right now (a few cents a look).',
    computer_input: 'Click, scroll, type or press keys on a computer\'s screen or on your own desk.',
    computer_browser: 'Use your own browser on one of the person\'s computers: open, click, fill, press, back, read, close.',
    computer_desk: 'Start, stop or check your own private desk on one of the person\'s computers.',
    computer_page_check: 'Draw a web page as a phone and a desktop see it, dark and light, and say what is wrong.',
    computer_copy_file: 'Copy one file (at most 256 KB) from one of the person\'s computers to another, never replacing a file.',
};

const STEPS_KEPT = `Its input (secrets removed; text typed or filled on a desk replaced) and its answer are kept as steps of this task for ${RETENTION_DAYS} days, seen only by the person, then deleted with the task.`;
/** What each tool keeps beyond the task's steps. Words, checked against the code they name. */
const KEPT = {
    computer_list: 'Nothing else.',
    computer_read: 'Nothing else: what it read is the step\'s answer.',
    computer_run: 'Nothing else: the program\'s output is the step\'s answer. An app opened with detach runs until your desk stops.',
    computer_write: 'The file stays on the person\'s computer. The text written is in the step\'s input (never on the approval card).',
    computer_screen: 'The picture goes to the vision model and is not stored. The last one is held in memory for at most one hour, so the person\'s task page can show what you saw; it is gone when the server restarts.',
    computer_input: 'Nothing else. Typed text is not shown on the approval card or in the task\'s steps.',
    computer_browser: 'Your browser profile on that machine keeps sign-ins and cookies from task to task (so the person signs in once). Filled text is not shown on the approval card or in the task\'s steps.',
    computer_desk: 'Your desk stops when the task ends, and its browser profile is saved back on the machine.',
    computer_page_check: 'The pictures stay on the machine\'s answer; only the findings in words come back.',
    computer_copy_file: 'The copy stays on the other computer. The file\'s content is never in the task\'s steps and never reaches a model: the answer is only where it went and its size.',
};

const FLOOR_WORDS = { money: 'money', password: 'a password', delete: 'a deletion', new_recipient: 'a new recipient' };

const isDeskTool = (name) => typeof name === 'string' && /^computer_[a-z_]+$/.test(name);
const compactOn = (ctx) => Boolean(ctx && ctx.config && ctx.config.loop && ctx.config.loop.compactDeskTools === true);

/** The short entry the model sees: no schema, so it may not guess one; the input comes from tool_details. */
function shortEntry(tool) {
    const first = String(tool.description || '').split(/(?<=\.)\s/)[0].slice(0, 160);
    return { type: 'function', function: { name: tool.name, description: `${SHORT[tool.name] || first}${LOAD}`, parameters: { type: 'object', properties: {}, additionalProperties: true } } };
}

const DEFINITION = { type: 'function', function: {
    name: NAME,
    description: 'Load one of the computer tools before you use it: its full input, when it waits for the person\'s approval, the rules this task runs under, and what is kept. Call it once per tool, just before you need that tool.',
    parameters: { type: 'object', properties: { tool: { type: 'string', description: 'the tool\'s name, for example computer_browser' } }, required: ['tool'] },
} };

// One input per action, enough for stepFor to name a target the way a real call would.
const SAMPLE = { machine: 'dev_example', url: 'https://example.com/', argv: ['ls'], path: '/home/example/notes.txt', mode: 'create', ref: 'e1', text: 'Next',
    from: 'dev_example', from_path: '/home/example/notes.txt', to: 'dev_other', to_path: '/home/example/copy.txt' };

const actionsOf = (input) => (input && input.properties && input.properties.action && Array.isArray(input.properties.action.enum)
    ? input.properties.action.enum : [null]);
const sampleFor = (action) => (action ? { ...SAMPLE, action } : { ...SAMPLE });

/** The approval gate's answer for each action this tool takes, read from the gate itself. */
function approvals(tool) {
    return actionsOf(tool.input).map((action) => {
        const input = sampleFor(action);
        const step = tool.acts === true ? (typeof tool.step === 'function' ? tool.step(input) : stepFor(tool.name, input)) : null;
        return {
            ...(action ? { action } : {}),
            asks: Boolean(step),
            ...(step ? { what: kinds.label(step.kind), always_allow: Boolean(step.target) && kinds.allowable(step.kind) } : {}),
        };
    });
}

/**
 * An older runtime definition ({ type: 'function', function }) in the registry's shape. That runtime asks the gate
 * with stepFor before every call, reads included, so a tool goes to its gate when stepFor names a step for any action.
 */
function fromDefinition(def) {
    const f = (def && def.function) || {};
    const acts = actionsOf(f.parameters).some((action) => Boolean(stepFor(f.name, sampleFor(action))));
    return { name: f.name, description: f.description, input: f.parameters, acts };
}

/** This run's own settings and rules for the tool (plan 11c), when the run has them. */
function runRules(tool, ctx) {
    const policy = ctx && ctx.runPolicy && typeof ctx.runPolicy === 'object' ? ctx.runPolicy : null;
    if (!policy) return { settings: null, rule: null, rules_on_input: 0 };
    const refused = runPolicy.settingsRefusal(policy.settings, tool);
    const rule = runPolicy.decide(policy, { tool, args: null });
    // Rules that look at the call's input can only be decided at the call: say how many there are.
    const onInput = [].concat(policy.site || [], policy.person || []).filter((r) => r && r.match && r.match.args
        && runPolicy.matches({ ...r, match: { ...r.match, args: null } }, { tool, args: null })).length;
    return { settings: refused || null, rule: rule ? { decision: rule.decision, why: rule.why, from: rule.source } : null, rules_on_input: onInput };
}

/** Everything the model needs before it calls this one tool. */
function describe(tool, ctx = {}) {
    const sw = ctx.connectorSwitches;
    const cap = tool.connector && sw && sw.connectors && sw.connectors[tool.connector] ? sw.connectors[tool.connector].cap : null;
    return {
        tool: tool.name,
        description: tool.description,
        input: tool.input,
        permission: {
            changes_things: tool.acts === true,
            approval: approvals(tool),
            approval_note: tool.acts === true
                ? 'asks: the step goes to the approval gate, and the agent\'s level decides whether it waits for the person; always_allow: the person may allow that exact step for good.'
                : 'It only reads, so the approval gate is not asked.',
            always_ask: `${levels.ALWAYS_ASK.map((c) => FLOOR_WORDS[c] || c).join(', ')}: always asked, at every level, never allowed for good.`,
            machine_level: 'The level the person set on the machine (list_my_computers) applies too: observe only reads, and at ask the machine itself waits for their approval of each run, write or action.',
            ...runRules(tool, ctx),
            ...(cap != null ? { calls_per_day: cap } : {}),
        },
        kept: `${STEPS_KEPT} ${KEPT[tool.name] || 'Nothing else.'}`,
        cost_usd: tool.costUsd || 0,
    };
}

module.exports = { NAME, DEFINITION, SHORT, KEPT, compactOn, isDeskTool, shortEntry, fromDefinition, describe };
