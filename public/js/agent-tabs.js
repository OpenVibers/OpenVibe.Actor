/* An agent's page in parts (12-12, the owner's phone: "page way too long, hide in tabs"). The server opens one part from
 * ?tab= (the kit's tabs are plain links, so it works without this file); this file switches at once, keeps the address in
 * step, and opens the part that holds a #section link: a form's redirect (#memory, #skills, #spend …) or a glance tile. */
(function () {
    'use strict';
    var panels = Array.prototype.slice.call(document.querySelectorAll('.pa-tabpanel[data-pa-tab]'));
    var nav = document.querySelector('.ovk-tabs');
    if (!panels.length || !nav) return;
    function show(name, opts) {
        var found = false;
        panels.forEach(function (p) {
            var on = p.getAttribute('data-pa-tab') === name;
            if (on) found = true;
            p.hidden = !on;
        });
        if (!found) return false;
        Array.prototype.forEach.call(nav.querySelectorAll('a'), function (a) {
            var key = (/[?&]tab=([a-z]+)/.exec(a.getAttribute('href') || '') || [])[1];
            if (key === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
        });
        if (!(opts && opts.keepUrl)) {
            try {
                var u = new URL(location.href);
                u.searchParams.set('tab', name);
                if (!(opts && opts.hash)) u.hash = '';
                history.replaceState(history.state, '', u.pathname + u.search + u.hash);
            } catch (e) { /* the page still shows the part */ }
        }
        return true;
    }
    /** The part that holds #id, opened, and the id brought into view. */
    function follow(hash, opts) {
        var id = String(hash || '').replace(/^#/, '');
        if (!id) return false;
        var target = document.getElementById(id);
        var panel = target && target.closest('.pa-tabpanel');
        if (!panel) return false;
        show(panel.getAttribute('data-pa-tab'), { hash: true, keepUrl: opts && opts.keepUrl });
        requestAnimationFrame(function () { target.scrollIntoView({ block: 'start' }); });
        return true;
    }
    nav.addEventListener('click', function (e) {
        var a = e.target.closest('a');
        if (!a || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        var key = (/[?&]tab=([a-z]+)/.exec(a.getAttribute('href') || '') || [])[1];
        if (key && show(key)) { e.preventDefault(); a.focus({ preventScroll: true }); }
    });
    // A link on this page to one of its parts (?tab=x#y, or #y alone): open it without a page load.
    document.addEventListener('click', function (e) {
        var a = e.target.closest('a[href]');
        if (!a || nav.contains(a) || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        var href = a.getAttribute('href') || '';
        var m = /^(?:\?tab=([a-z]+))?(#[A-Za-z][\w-]*)?$/.exec(href);
        if (!m || (!m[1] && !m[2])) return;
        if (m[2] ? follow(m[2]) : show(m[1])) e.preventDefault();
    });
    if (location.hash) follow(location.hash, { keepUrl: true });
    window.addEventListener('hashchange', function () { follow(location.hash, { keepUrl: true }); });
})();
