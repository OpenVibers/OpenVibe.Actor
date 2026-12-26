'use strict';

const { serviceFor, json, personOf } = require('./_openvibe');
const { handToPerson, PERSON_WAIT_MS, PERSON_POLL_MS } = require('./_person');
const driving = require('../../agents/driving');

const DAY_LINK_STEP = 'Your Actor needs you to finish one step on its desk.';
const machine = { type: 'string', description: 'the machine id (dev_…) from list_my_computers' };
// A guided hand-off (plan item 24): the one field the person should use on your browser's page, outlined for them with why.
const field = {
    type: 'object',
    description: 'optional, on a desk on the person\'s own computer (not a desk host): the one field on your browser\'s page the person should use, such as a photo to upload. It is outlined for them with why when they take over, and you go on only when it is ready (the right kind of file, shape and size, in that field). Never a password or code field: hand a sign-in over whole.',
    properties: {
        selector: { type: 'string', description: 'the CSS selector of that one field, for example input[name="avatar"]' },
        why: { type: 'string', description: 'one short sentence shown next to the field (at most 160 characters), for example "Add your profile photo here."' },
        expect: { type: 'object', description: 'what the field should end up holding', properties: { image: { type: 'boolean', description: 'false when it is not a picture' }, aspect: { type: 'string', description: 'the picture\'s shape, such as "1:1" or "16:9"' }, min_width: { type: 'integer' }, min_height: { type: 'integer' } } },
    },
    required: ['selector', 'why'],
};
const input = { type: 'object', properties: { machine, what: { type: 'string', description: 'the step, in one plain sentence, for example "Sign in to your Google account in the browser."' } }, required: ['machine', 'what'] };
const guidedOn = (ctx) => Boolean(ctx && ctx.config && ctx.config.guidedHandoff);

module.exports = {
    name: 'hand_to_person',
    description: 'Ask the person to do one step themselves on your own desk: a sign-in, a CAPTCHA, a code sent to their phone, a payment, or anything you must not or cannot do yourself. Get the page to that step first (your desk started with computer_desk). They get a link to watch the desk and take it over; this waits until they have used it and stopped (a few minutes at most), then tells you to look again before you go on. Never ask for a password, code or card number in your answer instead.',
    input,
    // The field is offered only where the guided hand-off is on (config.guidedHandoff, ACTOR_GUIDED_HANDOFF).
    inputFor: (ctx) => (guidedOn(ctx) ? { ...input, properties: { ...input.properties, field } } : input),
    scope: 'person',
    needs: { files: 'none', network: false },   // plan 11c: the run's files and network settings gate it
    acts: true,
    costUsd: 0,
    timeoutMs: 700_000,
    available: (ctx) => Boolean(ctx.config && ctx.config.services && ctx.config.services.botUrl && personOf(ctx.requester)),
    async run(input, ctx) {
        const core = serviceFor(ctx);
        const person = personOf(ctx.requester);
        if (!core.pcs.enabled || !person) return { text: json({ error: 'computers are only for a signed-in person\'s task' }), isError: true };
        // A desk on a desk host (an OpenVibe.Run session) is not the person's to take over yet.
        const desks = ctx.state && ctx.state.desks;
        const target = input.machine === 'any' && desks ? desks.placed : input.machine;
        // A day run on an OpenVibe computer hands over its attached desk-host session (an OpenVibe.Run session).
        const dayRun = ctx.day ? await ctx.day.run(ctx.taskId) : null;
        const host = dayRun?.computer.kind === 'openvibe' || Boolean(core.pcs.isSession && core.pcs.isSession(target));
        // A field is outlined and checked only on a desk on the person's own computer (Link's guide). A desk host has no
        // guide: refused before the person is called, so a hand-back there is never taken for a field that was ready.
        if (guidedOn(ctx) && input.field != null && host) {
            return { text: json({ error: 'field is for a desk on the person\'s own computer: a desk host cannot outline or check it. Hand the step over without field, then look at the field yourself before you go on.' }), isError: true };
        }
        if (ctx.day && host) return ctx.day.handoff(ctx.taskId, target, desks, ctx.signal);
        if (core.pcs.isSession && core.pcs.isSession(target)) {
            // A Run desk's Ask: the viewer takes the session's lease and says so in Actor's driving marker. Wait for the
            // person to take over and hand back, then let the agent look again. No note is passed in a tool result.
            const what = String(input.what || '').replace(/\s+/g, ' ').trim().slice(0, 300);
            if (ctx.emit) await ctx.emit({ step: 'text', text: `Needs you: ${what}` });
            const end = Date.now() + PERSON_WAIT_MS;
            let took = false;
            const pause = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); if (ctx.signal) ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
            while (Date.now() < end && !(ctx.signal && ctx.signal.aborted)) {
                if (driving.is(ctx.taskId)) took = true;
                else if (took) return { text: json({ done: true, note: 'The person used the desk and handed it back. Look at it again before you go on.', session_id: target.slice(4) }), data: { done: true } };
                await pause(PERSON_POLL_MS);
            }
            return { text: json({ done: false, note: took ? 'The person was still using the desk when the wait ended: tell them what is left.' : 'The person did not take the desk in time: tell them in your answer what is left for them to do.' }), data: { done: false } };
        }
        // A day run's journal and notices are not a prompt log: the person reads a fixed line, never the model's words.
        const { field: asked, ...plain } = input || {};
        const sent = ctx.day ? { ...plain, what: DAY_LINK_STEP } : plain;
        const data = await handToPerson(person, guidedOn(ctx) && asked != null ? { ...sent, field: asked } : sent, ctx, core);
        return { text: json(data), data };
    },
};
