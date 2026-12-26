/* /compare/:id (11-16): while a way is still working, the page asks for itself every few seconds and swaps the sides in
 * place when something changed (a side finished, the grading came in). Stops when everything is graded or the tab is
 * hidden for long. No framework; text arrives as the server rendered it. */
(function () {
    'use strict';
    // The form (/compare): two ways show, "Add a way" shows the next one, up to six. Without script all six show.
    var add = document.querySelector('.cmp-add');
    if (add) {
        var rows = Array.prototype.slice.call(document.querySelectorAll('[data-cmp-way]'));
        var shown = 0;
        rows.forEach(function (row, i) {
            var sel = row.querySelector('select');
            var keep = i < 2 || (sel && sel.value);
            row.hidden = !keep;
            if (keep) shown = i + 1;
        });
        add.hidden = shown >= rows.length;
        add.addEventListener('click', function () {
            var next = rows.filter(function (r) { return r.hidden; })[0];
            if (!next) return;
            next.hidden = false;
            var sel = next.querySelector('select');
            if (sel) sel.focus();
            add.hidden = !rows.some(function (r) { return r.hidden; });
        });
    }
    var lede = document.querySelector('[data-cmp-state]');
    if (!lede || lede.getAttribute('data-cmp-state') === 'done') return;
    // ov-scroll (and the navbar's keyboard reach for a box that scrolls) on markup this script drew.
    function rail(scope) {
        try { if (window.OpenVibeScroll) window.OpenVibeScroll.scan(scope); } catch (e) { /* a plain scroller still works */ }
        try { if (window.OpenVibeNavbar && window.OpenVibeNavbar.focusScrollers) window.OpenVibeNavbar.focusScrollers(); } catch (e) { /* the same */ }
    }
    // A status or grading change can redraw a card without changing the answer's links.
    function equivalentLink(before, after, current, oldAnswer, answer, inAnswer) {
        if (!current.matches('a[href]')) return null;
        function matches(card, panel) {
            return Array.prototype.filter.call(card.querySelectorAll('a[href]'), function (link) {
                return !!(panel && panel.contains(link)) === inAnswer
                    && link.textContent === current.textContent && link.getAttribute('href') === current.getAttribute('href')
                    && link.getAttribute('aria-label') === current.getAttribute('aria-label')
                    && link.getAttribute('target') === current.getAttribute('target');
            });
        }
        var was = matches(before, oldAnswer);
        var now = matches(after, answer);
        return was.length === now.length ? now[was.indexOf(current)] : null;
    }
    // Restore only focus owned by this card; an unchanged sibling or another part of the page is untouched.
    function swap(card, next) {
        var fresh = document.importNode(next, true);
        var old = card.querySelector('.cmp-answer');
        var answer = fresh.querySelector('.cmp-answer');
        var top = old ? old.scrollTop : 0;
        var active = document.activeElement;
        var focused = card.contains(active);
        var inAnswer = !!(old && old.contains(active));
        var link = focused && active !== old && active !== card
            ? equivalentLink(card, fresh, active, old, answer, inAnswer) : null;
        card.replaceWith(fresh);
        rail(fresh);
        if (answer && top) answer.scrollTop = top;
        if (focused) {
            var target = link || (inAnswer && answer) || fresh;
            // If the link disappeared or Shared is missing, keep the keyboard in the same region without adding a tab stop.
            if (!link && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
            target.focus({ preventScroll: true });
        }
    }
    var tries = 0;
    function tick() {
        if (document.hidden) { setTimeout(tick, 5000); return; }
        if (++tries > 400) return;
        fetch(location.href, { credentials: 'same-origin', headers: { Accept: 'text/html' }, cache: 'no-store' })
            .then(function (r) { return r.ok ? r.text() : null; })
            .then(function (text) {
                if (!text) { setTimeout(tick, 6000); return; }
                var doc = new DOMParser().parseFromString(text, 'text/html');
                var nextSides = doc.querySelector('.cmp-sides');
                var nextLede = doc.querySelector('[data-cmp-state]');
                var sides = document.querySelector('.cmp-sides');
                if (nextSides && sides) {
                    // Swap only the cards whose server revision (data-cmp-rev) changed. The live cards are never compared
                    // with the server's HTML: Shared's scripts decorate them (ov-scroll's rail and classes, the navbar's
                    // tabindex on a box that scrolls), so that comparison rebuilt them on every poll, dropping their scroll
                    // and focus. An unchanged card keeps its node; a changed one is swapped and its rail attached again.
                    var revs = function (list) { return Array.prototype.map.call(list, function (c) { return c.getAttribute('data-cmp-rev') || ''; }); };
                    var nextCards = nextSides.querySelectorAll(':scope > *');
                    var cards = sides.querySelectorAll(':scope > *');
                    var was = revs(cards);
                    var now = revs(nextCards);
                    if (was.length === now.length && now.every(Boolean)) {
                        Array.prototype.forEach.call(nextCards, function (next, i) {
                            if (was[i] !== now[i]) swap(cards[i], next);
                        });
                    } else {
                        // A side came or went, or a page drawn before revisions: the cards are drawn again.
                        sides.innerHTML = nextSides.innerHTML;
                        rail(sides);
                    }
                }
                if (nextLede) { lede.innerHTML = nextLede.innerHTML; lede.setAttribute('data-cmp-state', nextLede.getAttribute('data-cmp-state')); }
                if (lede.getAttribute('data-cmp-state') !== 'done') setTimeout(tick, 3000);
            })
            .catch(function () { setTimeout(tick, 6000); });
    }
    setTimeout(tick, 2500);
})();
