'use strict';
// Ask your agent on a chat shared with you (plan item 122, review of #893 on 36a018e3): a tap must not replace what the
// reader already wrote in their Vibe box. openvibe-shared's navbar hears the chip on the document (bubbling) and its
// prefill sets the box to the chip's words (search.js 4000 characters, then ov-session.js; or dock-vibe.js 8000).
// public/js/ask-keep-draft.js listens first (capture) and hands on the draft followed by the context, so the draft stays,
// the context is offered after it, nothing is sent, and no agent is named. Below, a page with the browser's order of
// listeners (capture before bubble) and a stand-in for Shared's chain; the class names are read from Shared itself.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const keep = require('../public/js/ask-keep-draft');

const CONTEXT = 'About this chat shared with me, "What is the cheapest Hetzner VPS?" (https://openvibe.actor/chat/tsk_01KDSHARED0000000000000000): ';
const MENU_BOX = '.ovs-vibe-body .ovse-compose textarea';
const DOCK_BOX = 'form.ovdk-send textarea';

/** A shared chat page with the reader's Vibe box (the menu's, or the Dock's own) and Shared's Ask chain on the document. */
function page({ draft = '', menu = true, script = true } = {}) {
    const listeners = [];
    const attrs = { 'data-ov-ask': CONTEXT };
    const chip = {
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        closest: (sel) => (sel === '[data-ov-ask]' || sel === '.ct-shared-note [data-ov-ask]' ? chip : null),
    };
    const box = { value: draft };
    const state = { agent: 'codes', sent: 0, asks: [] };
    const win = menu ? { OpenVibeSearch: { prefill: (t) => { box.value = String(t).slice(0, 4000).slice(0, 16000); return true; } } } : {};
    const doc = {
        addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture: Boolean(capture) }),
        querySelector: (sel) => (sel === (menu ? MENU_BOX : DOCK_BOX) ? box : null),
    };
    // Shared's navbar (navbar.js): a bubbling click listener on the document that opens Vibe with the words, unsent.
    doc.addEventListener('click', (e) => {
        const b = e.target.closest('[data-ov-ask]');
        if (!b) return;
        e.preventDefault();
        const text = b.getAttribute('data-ov-ask') || '';
        state.asks.push(text);
        if (win.OpenVibeSearch) win.OpenVibeSearch.prefill(text); else box.value = String(text).slice(0, 8000);
    });
    if (script) keep.install(doc, win);
    const tap = () => {
        const e = { target: chip, stopped: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
        for (const l of listeners.filter((x) => x.type === 'click' && x.capture)) { l.fn(e); if (e.stopped) return e; }
        for (const l of listeners.filter((x) => x.type === 'click' && !x.capture)) l.fn(e);
        return e;
    };
    return { box, state, tap, chip };
}

// The selectors are Shared's own boxes (the version this repository pins), so a rename there shows up here.
{
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const read = (f) => fs.readFileSync(path.join(shared, f), 'utf8');
    assert.ok(read('search.js').includes("'ovs-vibe-body'"), 'the menu\'s Vibe body');
    assert.ok(read('ov-session.js').includes("'ovse-compose'"), 'the session\'s composer slot');
    assert.ok(read('dock-vibe.js').includes("h('form', 'ovdk-send')"), 'the Dock\'s Vibe form');
    assert.ok(/'\[data-ov-ask\]'/.test(read('navbar.js')), 'the navbar hears data-ov-ask');
}

// What Shared does alone: the draft is gone (the review's finding). This is the behaviour the script prevents.
{
    const p = page({ draft: 'Compare it with Netcup for me', script: false });
    p.tap();
    assert.strictEqual(p.box.value, CONTEXT, 'without the script the context replaces the draft');
}

// An unsent draft in the menu's Vibe (the blank session reopened warm): kept as written, the context offered after it.
for (const menu of [true, false]) {
    const draft = 'Compare it with Netcup for me';
    const p = page({ draft, menu });
    const e = p.tap();
    assert.strictEqual(p.box.value, `${draft}\n\n${CONTEXT}`, `${menu ? 'menu' : 'Dock'}: the draft first, then the context`);
    assert.ok(p.box.value.startsWith(draft), 'the draft is untouched');
    assert.ok(!e.stopped && e.defaultPrevented, 'the navbar still opens Vibe; the tap posts nothing');
    assert.strictEqual(p.state.sent, 0, 'nothing is sent');
    assert.strictEqual(p.state.agent, 'codes', 'the chosen agent stays chosen');
    assert.ok(!/@\w/.test(p.state.asks[0].slice(draft.length)), 'the words added name no agent');
    // A second tap does not stack the context again.
    p.tap();
    assert.strictEqual(p.box.value, `${draft}\n\n${CONTEXT}`, 'a second tap keeps the box as it is');
}

// An empty (or blank) box gets the chip's words, as before.
for (const draft of ['', '   \n']) {
    const p = page({ draft });
    p.tap();
    assert.strictEqual(p.box.value, CONTEXT);
}

// A draft with no room left for the context keeps the box exactly; one over the box's limit is not cut at all.
{
    const near = 'x'.repeat(keep.MAX - 20);
    const p = page({ draft: near });
    p.tap();
    assert.strictEqual(p.box.value, near, 'no room: the draft as it is');
    const long = 'y'.repeat(keep.MAX + 500);
    const q = page({ draft: long, menu: true });
    const e = q.tap();
    assert.ok(e.stopped, 'an over-long draft: the tap stops before Shared would cut it');
    assert.strictEqual(q.box.value, long, 'not one character lost');
    assert.strictEqual(q.state.asks.length, 0);
}

// The words: pure, and the context is the chip's own attribute (kept across taps in data-ct-ask).
assert.deepStrictEqual(keep.words(CONTEXT, ''), { text: CONTEXT });
assert.deepStrictEqual(keep.words(CONTEXT, 'hello  \n'), { text: `hello\n\n${CONTEXT}` });
assert.deepStrictEqual(keep.words(CONTEXT, `before ${CONTEXT}after`), { text: `before ${CONTEXT}after` });
{
    const p = page({ draft: 'first' });
    p.tap();
    assert.strictEqual(p.chip.getAttribute('data-ct-ask'), CONTEXT, 'the chip remembers its own words');
    p.box.value = 'second';
    p.tap();
    assert.strictEqual(p.box.value, `second\n\n${CONTEXT}`, 'each tap starts from the chip\'s words, not the last draft');
}

console.log('ask keeps draft: all checks passed');
