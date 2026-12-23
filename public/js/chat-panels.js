/* Polling the Actor panels must not reset focus, scroll, or an unchanged approval control. */
(function () {
    'use strict';
    var requests = new WeakMap();
    function controlKey(el) {
        return el.tagName + ':' + (el.getAttribute('href') || el.name + '=' + el.value || '');
    }
    function restoreFocus(host, section, rowKey, activeKey) {
        var row = rowKey && Array.from(section.querySelectorAll('[data-ct-panel-row]')).find(function (r) {
            return r.getAttribute('data-ct-panel-row') === rowKey;
        });
        var scope = row || (!rowKey && section);
        var equivalent = scope && Array.from(scope.querySelectorAll('a[href], button, [tabindex]')).find(function (el) {
            return controlKey(el) === activeKey;
        });
        var panel = section.closest('[data-ct-panels]');
        // A withdrawn request must never hand focus to another request's Approve or Pay.
        var next = equivalent || (row && row.querySelector('a[href]'))
            || (!section.hidden && section.querySelector('[data-ct-panel-fallback]'))
            || (panel && panel.clientHeight && panel)
            || host.querySelector('#cc-composer textarea, #cc-composer [contenteditable="true"], .ac-messenger-body [contenteditable="true"], .ac-messenger-body textarea');
        if (next) next.focus();
    }
    function paint(host, box, h) {
        if (!h || !box.isConnected || !host.contains(box)) return;
        var tmp = document.createElement('div'); tmp.innerHTML = h;
        var fresh = tmp.firstElementChild;
        if (!fresh || box.isEqualNode(fresh)) return;
        var active = document.activeElement;
        var focused = box.contains(active);
        var row = focused && active.closest('[data-ct-panel-row]');
        var list = box.querySelector('.ct-now-list');
        var listTop = list && list.scrollTop;
        box.replaceWith(fresh);
        var nextList = fresh.querySelector('.ct-now-list');
        if (list && nextList) nextList.scrollTop = listTop;
        if (focused) restoreFocus(host, fresh, row && row.getAttribute('data-ct-panel-row'), controlKey(active));
    }
    window.ActorChatPanels = {
        refresh: function (host, part) {
            if (!host.isConnected) return;
            var box = host.querySelector(part === 'now' ? '[data-ct-now]' : '[data-ct-queue]');
            if (!box || requests.has(box)) return;
            var pending = fetch(part === 'now' ? '/chat/now' : '/chat/waiting', { credentials: 'same-origin' })
                .then(function (r) {
                    // Signed out (or another account in this browser): nothing of the last person's queue stays on
                    // screen with live Approve buttons. Any other failure keeps what is shown (null).
                    if (r.status === 401) return box.hasAttribute('data-ct-now') ? '<section class="ct-now" data-ct-now hidden></section>' : '<section class="ct-waiting" data-ct-queue hidden></section>';
                    return r.ok ? r.text() : null;
                })
                .then(function (h) { paint(host, box, h); })
                .catch(function () {})
                .finally(function () { requests.delete(box); });
            requests.set(box, pending);
            return pending;
        },
    };
})();
