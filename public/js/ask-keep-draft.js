/* Ask your agent on a chat shared with you (plan item 122) keeps what the reader already wrote.
 *
 * The chip (openvibe-shared kit.askAgent, data-ov-ask) is handled by the navbar: it opens the reader's Vibe and puts the
 * chip's words in its box, unsent. openvibe-shared's prefill (search.js and ov-session.js for the menu's Vibe,
 * dock-vibe.js for the Dock's own) sets the box to those words, so an unsent draft in it was lost. Before the navbar
 * hears the tap (a capture listener on the document runs first), this file reads the box the words will land in and
 * hands the navbar the draft, a blank line, then the chat's context: the draft stays as it was, the context is offered
 * after it with the caret at its end, and nothing is sent. The words still name no agent, so the agent the reader chose
 * stays chosen. The draft never leaves the reader's browser here: it goes from their box back into the same box.
 *   - no draft: the chip's own words, as before;
 *   - a draft that already holds this context (a second tap): the draft as it is, the context not repeated;
 *   - a draft with no room for the context (the menu's box keeps 4000 characters): the draft as it is;
 *   - a draft longer than that: the tap is stopped, so the box is not cut.
 * Pure words(context, draft) for test/ask-keep-draft.test.js; install(document, window) wires it in a browser.
 */
(function (root, factory) {
    'use strict';
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root && root.document) api.install(root.document, root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    // The fewest characters any Vibe box keeps from a prefill (openvibe-shared search.js: 4000; dock-vibe.js: 8000).
    var MAX = 4000;
    var CHIP = '.ct-shared-note [data-ov-ask]';
    var MENU_BOX = '.ovs-vibe-body .ovse-compose textarea';
    var DOCK_BOX = 'form.ovdk-send textarea';

    /** What the box should hold after the tap: { text } to hand on, or { keep: true } to leave the box untouched. */
    function words(context, draft) {
        var c = String(context == null ? '' : context);
        var d = String(draft == null ? '' : draft);
        if (!d.trim()) return { text: c };
        if (d.length > MAX) return { keep: true };
        if (d.indexOf(c.trim()) !== -1) return { text: d };
        var both = d.replace(/\s+$/, '') + '\n\n' + c;
        return both.length > MAX ? { text: d } : { text: both };
    }

    /** The box the navbar's Ask will fill: the menu's Vibe when the menu is there (OpenVibeDock.ask goes to it first). */
    function boxOf(doc, win) {
        var menu = win && win.OpenVibeSearch && typeof win.OpenVibeSearch.prefill === 'function';
        return doc.querySelector(menu ? MENU_BOX : DOCK_BOX);
    }

    function install(doc, win) {
        if (!doc || typeof doc.addEventListener !== 'function' || doc.__ctAskKeepsDraft) return;
        doc.__ctAskKeepsDraft = true;
        doc.addEventListener('click', function (e) {
            var chip = e.target && e.target.closest && e.target.closest(CHIP);
            if (!chip) return;
            var context = chip.getAttribute('data-ct-ask');
            if (context == null) { context = chip.getAttribute('data-ov-ask') || ''; chip.setAttribute('data-ct-ask', context); }
            var box = boxOf(doc, win);
            var next = words(context, box ? box.value : '');
            if (next.keep) { e.preventDefault(); e.stopPropagation(); return; }
            chip.setAttribute('data-ov-ask', next.text);
        }, true);
    }

    return { words: words, install: install, MAX: MAX };
});
