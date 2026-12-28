'use strict';

/**
 * computer_batch (plan 255, off by default: ACTOR_COMPUTER_BATCH=1): a few desk steps in one model turn, one combined
 * answer. It is not a shortcut around anything: each step is the same registry.run call a direct call makes (the run's
 * rules, the day guard, the chat card, the approval gate, the connector's daily count), an acting step gets its own
 * started mark and checkpoint before it starts, and each step is shown and kept as evidence of its own. The batch stops
 * at the first step that fails, is refused or waits for the person; the steps after it do not run.
 *
 * The loop runs it (runtime/loop.js runBatch); this file holds what the model reads and the rules a step must meet.
 */

const NAME = 'computer_batch';
const MAX_STEPS = 6;

const DEF = Object.freeze({
    type: 'function',
    function: {
        name: NAME,
        description: `Run up to ${MAX_STEPS} steps with your computer tools in one go, in order, and get one answer with every step's result. Use it for short runs you already know (open a page, read it, click, read again), not to guess. Each step is checked and approved exactly as if you called that tool yourself; the batch stops at the first step that fails or waits for the person, and the steps after it do not run.`,
        parameters: {
            type: 'object',
            properties: {
                steps: {
                    type: 'array', minItems: 1, maxItems: MAX_STEPS,
                    items: {
                        type: 'object',
                        properties: {
                            tool: { type: 'string', description: 'one of your computer_ tools, for example computer_browser' },
                            input: { type: 'object', description: 'that tool\'s own input, as you would give it to the tool' },
                        },
                        required: ['tool', 'input'],
                    },
                },
            },
            required: ['steps'],
        },
    },
});

/** May a batch step call this tool? Only a computer tool, never a batch in a batch, and only one the run offers. */
function batchable(name, offered) {
    return typeof name === 'string' && name.startsWith('computer_') && name !== NAME && (!offered || offered.has(name));
}

/** Is the batch worth offering beside these tools? Only where a computer tool it may call is offered. */
function offerable(tools) {
    return (tools || []).some((t) => t && t.function && batchable(t.function.name));
}

/**
 * The batch as the model sees it. With compact desk tools (plan 255, ACTOR_DESK_TOOLS_COMPACT) a computer tool is one
 * short line whose input only tool_details gives, so the model may not guess it: the batch says to load each step's tool
 * first. `compact` is true only where tool_details is offered beside it.
 */
function definition(compact) {
    if (!compact) return DEF;
    return { type: 'function', function: { ...DEF.function, description: `${DEF.function.description} Your computer tools are listed without their input: call tool_details for each tool a step uses before you put it in a batch.` } };
}

/**
 * Will this batch act? Only when one of its steps calls a tool that acts (`acts(name)`). A batch that only reads gets no
 * started mark before it runs, as a direct read gets none: a restart inside it asks nobody, and the run goes on from
 * the checkpoint it had.
 */
function acts(args, actsFn) {
    const steps = args && Array.isArray(args.steps) ? args.steps : [];
    return steps.some((s) => s && typeof s === 'object' && typeof s.tool === 'string' && actsFn(s.tool));
}

/** The first problem with the steps the model gave, or null. A bad step anywhere means no step runs. */
function stepsProblem(args, offered) {
    const steps = args && Array.isArray(args.steps) ? args.steps : null;
    if (!steps || !steps.length) return `steps: give 1 to ${MAX_STEPS} steps, each with tool and input. Nothing ran.`;
    if (steps.length > MAX_STEPS) return `at most ${MAX_STEPS} steps in one batch. Nothing ran.`;
    for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        if (!s || typeof s !== 'object' || !batchable(s.tool, offered)) {
            return `step ${i + 1}: ${s && typeof s.tool === 'string' ? `${s.tool.slice(0, 64)} is not one of your computer tools` : 'tool is missing'}. Nothing ran.`;
        }
        if (!s.input || typeof s.input !== 'object' || Array.isArray(s.input)) return `step ${i + 1}: input must be an object. Nothing ran.`;
    }
    return null;
}

module.exports = { NAME, MAX_STEPS, DEF, definition, batchable, offerable, acts, stepsProblem };
