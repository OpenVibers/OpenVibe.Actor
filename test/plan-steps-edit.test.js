'use strict';
/**
 * Edit the plan's steps (plan 247): on a running task the person rewrites the steps still to do, with a plain form.
 *   - the steps already done stay; the person's lines become the rest, the first of them in hand;
 *   - the live plan shows the new steps at once, and the run hears them as the person's words;
 *   - only the task's owner, from openvibe.actor itself, while the task runs; an empty list changes nothing.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const taskEvents = require('../public/js/task-events');
const { editedSteps, MAX_EDITED_STEPS } = require('../server/runtime/loop');

const taskIdOf = (res) => String(res.headers.get('location') || '').split('#')[0].split('/').filter(Boolean).pop();
const SAME = { origin: 'https://openvibe.actor' };

(async () => {
    const t = await boot();
    try {
        const bea = t.network.addUser('bea');
        const cy = t.network.addUser('cy');
        const s = t.ctx.s;

        await check('an edit keeps the done steps, takes the person\'s lines for the rest, and caps them', async () => {
            const steps = [{ goal: 'Read the page', state: 'done' }, { goal: 'Compare', state: 'active' }, { goal: 'Answer', state: 'pending' }];
            const out = editedSteps(steps, '- Check the shop\n\n2. Compare prices\n  ');
            assert.deepStrictEqual(out, [
                { goal: 'Read the page', state: 'done' },
                { goal: 'Check the shop', state: 'active' },
                { goal: 'Compare prices', state: 'pending' },
            ]);
            assert.strictEqual(editedSteps(steps, ' \n \n'), null, 'an empty list is not an edit');
            const many = editedSteps([], Array.from({ length: 10 }, (_, i) => `Step ${i}`).join('\n'));
            assert.strictEqual(many.length, MAX_EDITED_STEPS, 'the list is bounded');
        });

        await check('the live plan\'s steps form changes the steps still to do in the same run', async () => {
            t.providers.state.understand = null;
            t.providers.state.runtime = 'hang';
            const created = await t.get('/tasks', { as: bea, form: { task: 'Find three offers under ten euros', mode: 'balanced' }, headers: SAME });
            const id = taskIdOf(created);
            await t.waitFor(id, ['running']);
            let planned = false;
            for (const until = Date.now() + 60000; !planned && Date.now() < until;) {
                planned = (await store.eventsAfter(s, id, 0)).some((e) => e.step === 'plan' && taskEvents.plan(e.text));
                if (!planned) await new Promise((r) => setTimeout(r, 50));
            }
            assert.ok(planned, 'the live plan is visible before it is edited');
            const page = await t.get(`/tasks/${id}`, { as: bea });
            assert.match(page.text, new RegExp(`action="/tasks/${id}/steps"`), 'the live plan has a steps form');
            assert.match(page.text, /<textarea id="steps-text" name="steps"[^>]*>Do the task<\/textarea>/, 'it holds the steps still to do');

            const foreign = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Other' }, headers: { origin: 'https://evil.example' } });
            assert.strictEqual(foreign.status, 403, 'only from openvibe.actor itself');
            const other = await t.get(`/tasks/${id}/steps`, { as: cy, form: { steps: 'Other' }, headers: SAME });
            assert.strictEqual(other.status, 404, 'only the task\'s owner');
            const empty = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: '  ' }, headers: SAME });
            assert.match(String(empty.headers.get('location')), /steps=gone/, 'an empty list is refused');
            const refused = await t.get(String(empty.headers.get('location')).replace(/#.*$/, ''), { as: bea });
            assert.match(refused.text, /Those steps could not be changed/);

            const edited = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Search two shops\nCompare the prices\nAnswer with links' }, headers: SAME });
            assert.strictEqual(edited.status, 303);
            assert.ok(!String(edited.headers.get('location')).includes('steps=gone'), 'the running plan accepts the edit');
            let plan = null;
            for (const until = Date.now() + 30000; !plan && Date.now() < until;) {
                const events = await store.eventsAfter(s, id, 0);
                const last = [...events].reverse().find((e) => e.step === 'plan' && taskEvents.plan(e.text));
                const p = last ? taskEvents.plan(last.text) : null;
                if (p && p.steps.some((st) => st.goal === 'Search two shops')) plan = p;
                else await new Promise((r) => setTimeout(r, 50));
            }
            assert.ok(plan, 'the new steps are in the live plan');
            assert.deepStrictEqual(plan.steps.map((st) => st.goal), ['Search two shops', 'Compare the prices', 'Answer with links']);
            assert.strictEqual(plan.steps[0].state, 'active', 'the first new step is in hand');
            const after = await t.get(`/tasks/${id}`, { as: bea });
            assert.match(after.text, /<textarea id="steps-text" name="steps"[^>]*>Search two shops\nCompare the prices\nAnswer with links<\/textarea>/);

            await t.get(`/tasks/${id}/cancel`, { as: bea, form: { cancel: '1' }, headers: SAME });
            await t.waitFor(id);
            const gone = await t.get(`/tasks/${id}/steps`, { as: bea, form: { steps: 'Too late' }, headers: SAME });
            assert.strictEqual(gone.headers.get('location'), `/tasks/${id}`, 'a finished task\'s plan is not edited');
            const closed = await t.get(`/tasks/${id}`, { as: bea });
            assert.ok(!closed.text.includes('id="steps-text"'), 'and its page has no steps form');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
