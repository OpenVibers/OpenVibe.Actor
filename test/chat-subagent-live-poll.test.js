'use strict';
// Plan 126 (live), in the browser: public/js/chat.js reads an open run card again every two seconds while the card says
// a sub-agent is at work (data-ct-sub-live), and stops once it no longer does. The card's own mark is the server's
// answer of the moment: a page opened while a sub-agent worked must not keep reading the card after that sub-agent ended
// (the work list is swapped in place, the card's own element is not).
//   node test/chat-subagent-live-poll.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const CHAT_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');

/** The page in a DOM with chat.js running on it: its timers run by hand, its fetches go to the real server as `as`. */
function browser(t, html, as) {
    const { document, HTMLElement, Node } = parseHTML(html);
    const timers = new Map();
    let next = 0;
    const fetched = [];
    const pending = [];
    const add = (fn, ms, every) => { const id = ++next; timers.set(id, { fn, ms, every }); return id; };
    // The page's own globals, in a context of their own (linkedom's window falls back to Node's).
    const g = { document, HTMLElement, Node, JSON, Math, Date, Object, Array, String, Number, Boolean, Promise, Error, RegExp, encodeURIComponent, decodeURIComponent, parseInt, isNaN };
    g.setTimeout = (fn, ms) => add(fn, ms, false);
    g.setInterval = (fn, ms) => add(fn, ms, true);
    g.clearTimeout = g.clearInterval = (id) => { timers.delete(id); };
    g.requestAnimationFrame = (fn) => add(fn, 0, false);
    g.EventSource = class { constructor(url) { this.url = url; this.readyState = 1; } addEventListener() {} close() { this.readyState = 2; } };
    g.fetch = (url, o = {}) => {
        fetched.push(String(url));
        const p = (String(url).startsWith('/chat/turn/') ? t.get(String(url), { as }) : Promise.resolve({ status: 404, text: '', json() { return {}; } }))
            .then((r) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.text, json: async () => r.json() }));
        pending.push(p.catch(() => null));
        return p;
    };
    g.location = { protocol: 'https:', pathname: '/chat', search: '', hash: '', href: 'https://openvibe.actor/chat', reload() {} };
    g.Intl = Intl;
    g.console = { log() {}, warn() {}, error() {} };
    g.window = g;
    g.addEventListener = () => {};
    g.navigator = { userAgent: 'test' };
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    vm.runInNewContext(CHAT_JS, g);
    /** Every timer due within `ms` of now runs once (an interval once per tick asked for). */
    const tick = async (ms) => {
        for (const [id, x] of [...timers]) {
            if (x.ms > ms) continue;
            if (!x.every) timers.delete(id);
            try { x.fn(); } catch { /* a part of the page this test does not stand in for */ }
        }
        // The fetches those timers started, and what their answers do, settle before the next tick.
        while (pending.length) await pending.shift();
        await new Promise((resolve) => setImmediate(resolve));
    };
    return { document, fetched, tick };
}

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const s = t.ctx.s;
    const realWorking = t.ctx.loop.workingSubAgents;
    try {
        const id = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare the price of A and B' }, headers: SAME })).json().id;
        await t.waitFor(id);
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd9', input: 'Price of B' });
        await store.updateTask(s, id, { state: 'running' });
        t.ctx.loop.workingSubAgents = (taskId) => (taskId === id ? [{ call_id: 'd9', goal: 'Price of B', steps: {
            list: [{ title: 'Searched the web for B price', full: 'Searched the web for B price', ok: null }], before: 0 } }] : []);

        await check('a page opened while a sub-agent works stops reading the card again once that sub-agent has ended', async () => {
            const page = (await t.get(`/chat/${id}`, { as: kim })).text;
            assert.match(page, /<article class="ovt-card ct-run" data-ct-run="[^"]+" data-ct-sub-live>/, 'the card says a sub-agent is at work');
            const b = browser(t, page, kim);
            const turns = () => b.fetched.filter((u) => u === `/chat/turn/${encodeURIComponent(id)}`).length;
            await b.tick(2000);   // the two-second look: a sub-agent's rows show
            await b.tick(450);    // ...and the card is read again
            assert.strictEqual(turns(), 1, `read once while it works: ${b.fetched.join(', ')}`);

            // The sub-agent ends; the task goes on (its next step is still to come).
            t.ctx.loop.workingSubAgents = () => [];
            await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'delegate', call_id: 'd9', text: 'Sub-agent: 1 step, 1 finding. B costs 42.',
                sub_steps: { list: [{ title: 'Searched the web for B price', ok: true }], more: 0 } });
            await b.tick(2000);
            await b.tick(450);
            assert.strictEqual(turns(), 2, 'the card is read once more and shows the sub-agent finished');
            const card = b.document.querySelector('[data-ct-run]');
            assert.ok(card, 'the card is still there: the task runs');
            assert.ok(!b.document.querySelector('[data-ct-sub-live]'), `nothing on the card says a sub-agent works any more: ${card.outerHTML}`);
            for (let i = 0; i < 3; i++) { await b.tick(2000); await b.tick(450); }
            assert.strictEqual(turns(), 2, 'and the card is not read again every two seconds for the rest of the run');
        });
    } finally {
        t.ctx.loop.workingSubAgents = realWorking;
        await t.close();
    }
    done();
})();
