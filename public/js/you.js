// The Daily limits form on /you (plan 250), pure so test/actor-day-limits.test.js runs it in Node.
// changedCaps: only the limits the person changed are sent; the server keeps the others, so two open tabs that each
// change a different limit keep both. syncLimits: the page's refresh brings each field the saved value, except a field
// with an unsaved draft, which keeps it (its baseline still moves, so a later save sends only what differs).
(function (root) {
    const NAMES = ['usd', 'minutes', 'runs'];
    function changedCaps(fields) {
        const caps = {};
        for (const f of fields) {
            if (!NAMES.includes(f.name)) continue;
            const v = String(f.value).trim();
            if (v === String(f.defaultValue).trim()) continue;
            caps[f.name] = v === '' ? (f.name === 'runs' ? null : NaN) : Number(v);
        }
        return Object.keys(caps).length ? caps : null;
    }
    function syncLimits(current, next) {
        const fresh = new Map(Array.from(next, (n) => [n.name, n]));
        for (const f of current) {
            const n = fresh.get(f.name);
            if (!n || !NAMES.includes(f.name)) continue;
            const draft = f.value !== f.defaultValue;
            f.defaultValue = n.defaultValue;
            if (!draft) f.value = n.defaultValue;
        }
    }
    const api = { changedCaps, syncLimits };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OpenVibeActorLimits = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
(function () {
    'use strict';
    if (typeof document === 'undefined' || !document.querySelector('[data-actor-page]')) return;
    const $ = s => document.querySelector(s);
    const limits = window.OpenVibeActorLimits;
    if (document.querySelector('[data-ov-machines]') && !window.OpenVibeMachines) {
        const picker = document.createElement('script');
        picker.src = '/shared/machines.js';
        picker.defer = true;
        document.head.append(picker);
    }
    const api = '/api/v1/me/actor';
    let controlling = false, oldFrame = null, cursor = null;
    function notice(text, error) { const n = $('#ay-notice'); if (n) { n.textContent = text; n.classList.toggle('ay-error', !!error); } }
    // An error stands by what failed (plan 55): the form it came from (the docked composer's own note line), the row of
    // the button, the switch or the screen. The notice at the top was far from the composer and the sheets. One error at
    // a time; the next action clears it, and the page's refresh keeps a section that shows one while what it shows holds.
    const SPOT = '.ay-actions,.ay-run-model-row,.ay-goal header,.ay-goal footer,.ay-check,.ay-screen';
    function clearErrors() {
        document.querySelectorAll('.ay-msg').forEach(m => m.remove());
        document.querySelectorAll('[data-ay-error]').forEach(m => { m.textContent = ''; delete m.dataset.tone; m.removeAttribute('data-ay-error'); });
        const n = $('#ay-notice'); if (n && n.classList.contains('ay-error')) notice('');
    }
    function fail(err, at) {
        clearErrors();
        const text = (err && err.message) || 'That step could not be completed. Please try again.';
        const el = at && at.closest ? at : null, page = document.querySelector('[data-actor-page]');
        if (!el || !page || !page.contains(el)) return notice(text, true);
        const form = el.closest('form'), note = form && form.querySelector('[data-ovt-note]');
        if (note) {
            const ctx = form.__ovc && form.__ovc.ctx;
            if (ctx && typeof ctx.note === 'function') ctx.note(text, 'error');
            else { note.textContent = text; note.dataset.tone = 'error'; note.setAttribute('data-ay-error', ''); }
            return;
        }
        const msg = document.createElement('p');
        msg.className = 'ovk-msg ay-msg'; msg.dataset.tone = 'error'; msg.setAttribute('role', 'alert'); msg.textContent = text;
        const bar = !form && el.closest('.ay-bar');
        if (form) form.append(msg);
        else if (bar) { bar.classList.remove('is-tucked'); bar.append(msg); }
        else (el.closest(SPOT) || el.closest('button,input,select') || el).after(msg);
        if (!bar) msg.scrollIntoView({ block: 'nearest' });
    }
    async function request(path, body, method) {
        clearErrors();
        const verb = method || (body === undefined ? 'GET' : 'POST');
        const r = await fetch(api + path, { method: verb, credentials: 'same-origin', headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        if (verb !== 'GET') changes++;
        const value = await r.json();
        if (!r.ok) throw new Error(value.detail || 'That step could not be completed. Please try again.');
        return value;
    }
    // The control in a freshly rendered section that is the one in focus in the old (#890 review: the plan's task link lost
    // focus on each refresh). A control's identity is its own id, link, name and data- attributes (its words when it has none)
    // and those of every element around it in the section: the form of the task it acts on (data-task), the Ask it answers
    // (data-ask, data-answer-form), the screen it shows (data-session). The new control is drawn by the server and the old one
    // has been worked on by the page's scripts since (they add marks such as data-ov-field or …-wired), so the new one is the
    // twin when it sits at the same depth under the same tags and every such attribute it carries, at every level, the old
    // one carries with the same value; and it is the only one each way. So a Switch for task A or an answer to Ask 1 never
    // hands the keyboard to task B's Switch or Ask 2's field when the refresh swaps them in.
    const marks = el => [...el.attributes].filter(x => x.name === 'id' || x.name === 'href' || x.name === 'name' || x.name.startsWith('data-'));
    function covers(old, from, drawn, into) {
        if (old.tagName !== drawn.tagName) return false;
        const own = marks(drawn);
        if (!own.length && old.textContent.trim() !== drawn.textContent.trim()) return false;
        let o = old, d = drawn;
        for (; o && o !== from && d && d !== into; o = o.parentElement, d = d.parentElement) {
            if (o.tagName !== d.tagName || !marks(d).every(x => o.getAttribute(x.name) === x.value)) return false;
        }
        return o === from && d === into;
    }
    function twinOf(el, from, into) {
        const sel = el.tagName.toLowerCase(), found = [...into.querySelectorAll(sel)].filter(d => covers(el, from, d, into));
        if (found.length !== 1) return null;
        return [...from.querySelectorAll(sel)].filter(o => covers(o, from, found[0], into)).length === 1 ? found[0] : null;
    }
    // No twin (the task, the Ask or the action is another now): the keyboard stays in the section, on the section itself,
    // which does nothing when pressed, rather than on a control that would act on something you never chose.
    // A section drawn hidden (the last Ask answered or declined) cannot hold it: Now, which is always shown, does.
    function hold(section) {
        if (section.hidden) section = document.getElementById('ay-now');
        if (!section || section.hidden) return;
        section.tabIndex = -1;
        section.classList.add('ay-focus-held');
        section.addEventListener('blur', () => { section.removeAttribute('tabindex'); section.classList.remove('ay-focus-held'); }, { once: true });
        section.focus({ preventScroll: true });
    }
    // A refresh asked for while one is on its way runs again after it, and a page drawn by the server before a change
    // that has answered since is dropped and fetched again (plan 55): a removed message is never drawn back. The one asked
    // for meanwhile is answered by that run, so its caller hears when the page could not be updated (an answered Ask says
    // so by itself) instead of being told at once that all is well (AW-02 review).
    let again = false, changes = 0, refreshing = null;
    function refresh() {
        if (document.querySelector('dialog[open]') || controlling || !document.querySelector('[data-actor-page]')) return Promise.resolve();
        if (refreshing) { again = true; return refreshing; }
        const run = redraw().finally(() => { if (refreshing === run) refreshing = null; });
        refreshing = run;
        return run;
    }
    async function redraw() {
        do {
            again = false;
            const seen = changes;
            const r = await fetch('/you?fragment=1', { credentials: 'same-origin' });
            if (!r.ok) return;
            const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
            if (seen !== changes) { again = true; continue; }
            // A sheet opened, or the screen taken, while the page was read: nothing under it is replaced.
            if (controlling || document.querySelector('dialog[open]')) return;
            for (const id of ['ay-header','ay-now','ay-asks','ay-today','ay-review','ay-goals','ay-replies','ay-brain','ay-limits-status','ay-money-total']) {
                // Read on each section: a section swapped before this one may have handed the keyboard to this one.
                const current = document.getElementById(id), next = doc.getElementById(id), focused = document.activeElement;
                // A section showing an error is kept while it is still about what the section shows; once its
                // data-ay-state moved on (Now: another assignment started, or it stopped), the error is stale.
                if (current && current.querySelector('.ay-msg') && (!next || current.dataset.ayState === next.dataset.ayState)) continue;
                // The bar keeps its place: tucked away stays tucked away while you read (2026-11-15).
                if (current && next && current.classList.contains('is-tucked')) next.classList.add('is-tucked');
                if (!current || !next) continue;
                const inside = Boolean(focused && focused !== document.body && current.contains(focused));
                const twin = inside && focused !== current ? twinOf(focused, current, next) : null;
                current.replaceWith(next);
                // Focus keeps its place: the section is swapped whole, and the link or button you were on went with it,
                // so the keyboard fell back to the top of the page every 15 s. The same control in the new section takes
                // it; when there is none, the new section holds it (never a control for another task or Ask).
                if (twin) {
                    // A menu or fold the control sits in (More, Earlier days) is drawn closed: it stays open as you had it,
                    // or the control could not take the keyboard.
                    for (let o = focused.parentElement, d = twin.parentElement; o && o !== current && d; o = o.parentElement, d = d.parentElement) if (o.tagName === 'DETAILS' && o.open) d.open = true;
                    // What you were typing in it (an Ask's answer) stays typed: the server draws the field empty.
                    if ('value' in focused && !/^(checkbox|radio|button|submit|reset)$/i.test(focused.type || '') && 'value' in twin && !twin.value) twin.value = focused.value;
                    twin.focus({ preventScroll: true });
                }
                // The twin may still refuse it (drawn hidden, as Hand back is once the screen is handed back).
                if (inside && document.activeElement !== twin) hold(next);
            }
            // "You told it" is hidden while nothing in it has been read; it shows once a run reads a message.
            const said = document.getElementById('ay-tell'), saidNext = doc.getElementById('ay-tell');
            if (said && saidNext) said.hidden = saidNext.hidden;
            // Today's use is current after a run or past midnight UTC; a limit being typed is not overwritten.
            const form = document.getElementById('ay-limits'), fresh = doc.getElementById('ay-limits');
            if (form && fresh) limits.syncLimits(form.querySelectorAll('input[name]'), fresh.querySelectorAll('input[name]'));
            window.OpenVibeKitWeb?.enhance(document);
        } while (again);
    }
    const handle = fn => async ev => { try { await fn(ev); } catch (err) { fail(err, ev.target); } };
    // The Computer card's Save (plan 55) is outside its form, out of the shared picker's reach: that picker rests every
    // submit in its form while you have no Link computer, which held Save for the two choices that need none. Save rests
    // only while "Your computer" is chosen and the picker has none to offer, and while a save is on its way.
    function computerSave() {
        const f = $('#ay-computer-form'), save = $('[data-computer-save]'); if (!f || !save) return;
        const kind = f.querySelector('input[name="kind"]:checked'), host = f.querySelector('[data-ov-machines]');
        save.disabled = save.hasAttribute('data-saving') || Boolean(kind && kind.value === 'link' && host && host.dataset.state === 'none');
    }
    if ($('#ay-computer-form')) {
        $('#ay-computer-form').addEventListener('change', computerSave);
        const host = $('#ay-computer-form [data-ov-machines]');
        if (host) new MutationObserver(computerSave).observe(host, { attributes: true, attributeFilter: ['data-state'] });
        computerSave();
    }
    // An answer can say what became of the Actor's screen (AW-02: it had already closed, or the sign-in was saved but the
    // screen closed before it was taken back) or how much of a long answer the Actor reads. The Ask leaves the page, so
    // its note is shown here, and a page that then fails to refresh does not lose it: both are said, by the Ask that was
    // answered (plan 55: an error stands by what failed).
    async function answer(path, body, at) {
        const out = await request(path, body);
        const note = out && out.answered && out.answered.note;
        try { await refresh(); }
        catch (err) { fail(new Error((note ? note + ' ' : '') + 'Your answer was sent, but this page could not be updated: ' + err.message), at); return; }
        if (note) notice(note);
    }
    async function take() {
        await request('/computer/take', {});
        controlling = true;
        const stage = $('.ay-screen');
        if (stage) { stage.dataset.control = 'true'; stage.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        if ($('#ay-type')) $('#ay-type').hidden = false;
        if ($('[data-back]')) $('[data-back]').hidden = false;
        notice('The screen is yours. Sign in there, then choose Done.');
    }
    async function input(value) { const result=await request('/computer/input', { kind: 'input', value }); if(result.result==='refused') throw new Error('Take over the screen before using it.'); return result; }
    async function showSites() {
        const result = await request('/sites');
        const list = document.createElement('ul');
        for (const site of result.sites) {
            const li = document.createElement('li'), span = document.createElement('span'), b = document.createElement('button');
            span.textContent = site; b.textContent = 'Sign it out'; b.className = 'ovk-btn ovk-btn--quiet'; b.type = 'button'; b.dataset.signOut = site;
            li.append(span,b); list.append(li);
        }
        $('#ay-sites').replaceChildren(list);
        if (!result.sites.length) $('#ay-sites').textContent = 'No saved sign-ins yet.';
    }
    async function edit(goal, lane) {
        const f = $('#ay-goal-form'); f.reset();
        const defaults = await request('/lanes');
        const g = goal || { lane: lane || 'custom', text: '', budget: defaults[lane || 'custom'].budget, asks_before: defaults[lane || 'custom'].asks_before, every_minutes: 1440 };
        for (const k of ['id','text','lane']) f.elements[k].value = g[k] || '';
        f.elements.usd.value = g.budget.usd; f.elements.minutes.value = g.budget.minutes;
        f.elements.hours.value = g.every_minutes / 60; f.elements.asks_before.value = g.asks_before.join('\n');
        f.elements.zone.value = g.schedule?.zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
        f.elements.start.value = g.schedule?.start ?? 9; f.elements.end.value = g.schedule?.end ?? 18;
        f.querySelectorAll('[name=day]').forEach(n => { n.checked = !g.schedule || g.schedule.days.includes(Number(n.value)); });
        $('[data-delete-goal]').hidden = !g.id;
        $('#ay-lanes').close(); $('#ay-goal-editor').showModal();
    }
    document.addEventListener('click', handle(async ev => {
        const b = ev.target.closest('button'); if (!b || !b.closest('[data-actor-page]')) return;
        // A done action replaces the last notice, so an earlier refusal never stays red over what happened since. A refusal
        // stands by its button (plan 55), and the top line no longer says what an earlier press did ("Started: ...").
        if (b.dataset.action) { notice(''); const r = await request('/' + b.dataset.action, {}); notice(r.do_now ? r.do_now.notice : ''); await refresh(); }
        else if (b.hasAttribute('data-rename')) { const name = window.prompt('Your Actor’s name', $('.ay-name-button').textContent); if (name) { await request('', { name }, 'PATCH'); await refresh(); } }
        else if (b.dataset.jump) document.getElementById(b.dataset.jump)?.scrollIntoView({ behavior:'smooth' });
        else if (b.dataset.limit) { await request('/limits/today', b.hasAttribute('data-limit-not-now') ? { limit: b.dataset.limit, day: b.dataset.limitDay, actor: b.dataset.limitActor, decision: 'not_now' } : { limit: b.dataset.limit, day: b.dataset.limitDay, actor: b.dataset.limitActor, decision: 'raise', to: Number(b.dataset.limitTo) }); await refresh(); }
        else if (b.dataset.answer || b.dataset.decline) { controlling = false; await answer('/asks/' + (b.dataset.answer || b.dataset.decline) + (b.dataset.decline ? '/decline' : '/answer'), { text: b.dataset.text || '' }, b); }
        else if (b.hasAttribute('data-sign-in') || b.hasAttribute('data-take')) await take();
        else if (b.hasAttribute('data-back')) { await request('/computer/back', {}); controlling = false; notice('Your Actor has the screen again.'); await refresh(); }
        else if (b.hasAttribute('data-fullscreen')) await $('.ay-screen')?.requestFullscreen();
        else if (b.dataset.key && controlling) await input({ action:'key', keys:b.dataset.key });
        else if (b.dataset.lane) await edit(null,b.dataset.lane);
        else if (b.dataset.editGoal) await edit(JSON.parse(b.dataset.goal));
        else if (b.hasAttribute('data-delete-goal')) { if (window.confirm('Delete this goal?')) { await request('/goals/' + $('#ay-goal-form').elements.id.value, undefined, 'DELETE'); $('#ay-goal-editor').close(); await refresh(); } }
        else if (b.dataset.brain) { const id = $('#ay-brain-goal').value; await request(id ? '/goals/' + id : '', id ? { brain_override:b.dataset.brain } : { brain:b.dataset.brain }, 'PATCH'); $('#ay-brain').close(); notice('From the next step.'); await refresh(); }
        else if (b.dataset.unqueue) {
            // Remove a message it has not read (plan 55). One press, one request; a message it read in the meantime stays,
            // and the list is drawn again from the server so it never shows a removal that did not happen.
            if (b.disabled) return;
            b.disabled = true;
            try { await request('/messages/' + encodeURIComponent(b.dataset.unqueue), undefined, 'DELETE'); b.closest('li')?.remove(); notice('Removed. Your Actor will not read it.'); }
            catch (err) { await refresh().catch(() => {}); fail(err, $('#ay-queue') || null); return; }
            finally { b.disabled = false; }
            await refresh();
        }
        else if (b.hasAttribute('data-sites')) await showSites();
        else if (b.dataset.signOut) { await request('/sites/' + encodeURIComponent(b.dataset.signOut),undefined,'DELETE'); await showSites(); }
        else if (b.hasAttribute('data-computer-time')) { const h=await request('/computer-log'); const list=document.createElement('ul'); for(const row of h.sessions) { const li=document.createElement('li'); li.textContent=new Date(row.timings.created_at).toLocaleDateString()+' · '+Math.ceil(row.usage.desk_seconds/60)+' minutes'; list.append(li); } $('#ay-computer-time').replaceChildren(list); if(!h.sessions.length) $('#ay-computer-time').textContent='No computer time yet.'; }
        else if (b.hasAttribute('data-history')) { const h = await request('/computer-log'); $('#ay-history').textContent = h.actions.map(x => new Date(x.at).toLocaleTimeString() + ' · ' + (x.actor.kind === 'person' ? 'You took over' : x.actor.kind === 'ai' ? 'Handed back to your Actor' : 'Control ended')).join('\n') || 'No take-overs yet.'; }
        else if (b.hasAttribute('data-earlier')) {
            const before = cursor || b.dataset.before;
            const result = await request('/journal?limit=100' + (before ? '&before=' + encodeURIComponent(before) : ''));
            cursor = result.next_cursor;
            const list = document.createElement('ul');
            list.className = 'ay-journal ay-journal--earlier';
            for (const j of result.items) {
                const li = document.createElement('li'), time = document.createElement('time'), body = document.createElement('div');
                time.dateTime = j.created_at;
                time.textContent = new Date(j.created_at).toLocaleString();
                if (j.thumbnail_src) {
                    const img = document.createElement('img');
                    img.loading = 'lazy';
                    img.alt = 'Screen from this step';
                    img.src = j.thumbnail_src;
                    body.append(img);
                }
                const text = document.createElement('p');
                text.append(time, ' · ' + j.text);
                body.append(text);
                li.append(body);
                list.append(li);
            }
            b.before(list);
            b.hidden = !result.next_cursor || !result.items.length;
        }
    }));
    document.addEventListener('change', handle(async ev => {
        const n = ev.target;
        if (n.id === 'ay-brain-goal') {
            // The Brain sheet shows the selected goal's own override, or the Actor's saved choice when "Your Actor"
            // is picked (and the goal has no override). Both Link labels are the same choice.
            const option = n.options[n.selectedIndex];
            const target = (option && option.dataset.brainOverride) || n.dataset.actorBrain || 'auto';
            const same = (a, b) => a === b || (a === 'own:link' && b === 'own:node') || (a === 'own:node' && b === 'own:link');
            for (const b of document.querySelectorAll('#ay-brain [data-brain]')) {
                b.querySelector('[aria-label="Selected"]')?.remove();
                if (same(b.dataset.brain, target)) {
                    const mark = document.createElement('span');
                    mark.setAttribute('aria-label', 'Selected');
                    mark.textContent = '✓';
                    b.append(mark);
                }
            }
            return;
        }
        if (n.dataset.goalToggle) { await request('/goals/' + n.dataset.goalToggle, { enabled:n.checked }, 'PATCH'); await refresh(); }
        if (n.hasAttribute('data-adult')) { await request('', { adult_opt_in:n.checked }, 'PATCH'); $('#ay-brain').close(); await refresh(); }
    }));
    document.addEventListener('submit', handle(async ev => {
        const f = ev.target; if (!f.closest('[data-actor-page]')) return; ev.preventDefault();
        const fields = new FormData(f);
        if (f.getAttribute('id') === 'ay-tell-form') {
            const attachments = [];
            for (const file of fields.getAll('files')) if (file.size) { if (file.size > 8000 || attachments.length >= 5) throw new Error('Attach up to five text files, each under 8 KB.'); attachments.push({ name:file.name,text:await file.text() }); }
            await request('/tell', { text:fields.get('text'), attachments }); f.reset(); notice('Your Actor will read this on its next step.'); await refresh();
        } else if (f.getAttribute('id') === 'ay-goal-form') {
            const id = fields.get('id'), body = { text:fields.get('text'),lane:fields.get('lane'),every_minutes:Math.round(Number(fields.get('hours'))*60),budget:{usd:Number(fields.get('usd')),minutes:Number(fields.get('minutes'))},asks_before:String(fields.get('asks_before')).split('\n').map(x=>x.trim()).filter(Boolean),schedule:{days:fields.getAll('day').map(Number),start:Number(fields.get('start')),end:Number(fields.get('end')),zone:fields.get('zone')} };
            await request('/goals' + (id ? '/' + id : ''),body,id?'PATCH':'POST'); $('#ay-goal-editor').close(); await refresh();
        } else if (f.getAttribute('id') === 'ay-run-model') { await request('/runs/' + encodeURIComponent(f.dataset.task) + '/model',{model:fields.get('model')}); notice('The next step will use that model.'); await refresh(); }
        else if (f.getAttribute('id') === 'ay-limits') { const caps = limits.changedCaps(f.querySelectorAll('input[name]')); if (!caps) { notice('No limit changed.'); return; } await request('', { caps }, 'PATCH'); notice('Limits saved.'); location.reload(); }
        else if (f.getAttribute('id') === 'ay-earn') { await request('/earnings',{text:fields.get('text'),usd:Number(fields.get('usd')),confirmed:fields.get('confirmed')==='on'}); f.reset(); notice('Earnings added.'); location.reload(); }
        else if (f.getAttribute('id') === 'ay-computer-form') {
            const save = $('[data-computer-save]'); if (save && save.hasAttribute('data-saving')) return;
            const kind=fields.get('kind');
            if (save) { save.setAttribute('data-saving', ''); computerSave(); }
            notice(''); // an earlier "Computer saved." never stands beside this save's own error
            try { await request('',{computer:{kind,...(kind==='link'?{machine_id:fields.get('machine_id')}:{})}},'PATCH'); }
            finally { if (save) { save.removeAttribute('data-saving'); computerSave(); } }
            notice('Computer saved.'); await refresh();
        }
        else if (f.getAttribute('id') === 'ay-type' && controlling) { const text=fields.get('text'); f.reset(); await input({action:'type',text}); }
        else if (f.dataset.answerForm) await answer('/asks/' + f.dataset.answerForm + '/answer',{text:fields.get('text')}, f);
    }));
    document.addEventListener('click', handle(async ev => {
        if (ev.target.id !== 'ay-screen' || !controlling) return;
        const img=ev.target, r=img.getBoundingClientRect(), width=img.naturalWidth, height=img.naturalHeight;
        if (!width || !height) return;
        const scale=Math.min(r.width/width,r.height/height), left=r.left+(r.width-width*scale)/2, top=r.top+(r.height-height*scale)/2;
        const x=Math.round((ev.clientX-left)/scale), y=Math.round((ev.clientY-top)/scale);
        if(x>=0 && x<width && y>=0 && y<height) await input({action:'click',x,y,width,height});
    }));
    document.addEventListener('wheel', ev => {
        if(ev.target.id!=='ay-screen' || !controlling) return;
        ev.preventDefault();
        input({action:'scroll',dy:Math.sign(ev.deltaY)*3}).catch(err=>fail(err,ev.target));
    },{passive:false});
    // A change saved in the Share sheet redraws Now as the sheet closes (the page does not redraw under an open dialog),
    // so "Who can open it" says the new audience at once instead of at the next poll.
    let shareChanged = false;
    document.addEventListener('ov-share:change', () => { shareChanged = true; });
    document.addEventListener('close', ev => { if (shareChanged && ev.target.matches && ev.target.matches('dialog.ov-share')) { shareChanged = false; refresh().catch(()=>{}); } }, true);
    const poll=setInterval(() => { if (!document.querySelector('[data-actor-page]')) return clearInterval(poll); if (!document.hidden) refresh().catch(()=>{}); },15000);
    const frames=setInterval(async () => {
        const img=$('#ay-screen'); if (!document.querySelector('[data-actor-page]')) return clearInterval(frames); if (!img || document.hidden) return;
        try { const r=await fetch(api+'/computer/still',{credentials:'same-origin'}); if(!r.ok)return; const next=URL.createObjectURL(await r.blob()); img.src=next; if(oldFrame)URL.revokeObjectURL(oldFrame); oldFrame=next; } catch {}
    },2000);
})();
// More (the status bar): it closes when one of its items is chosen, or on a press anywhere else.
if (typeof document !== 'undefined') document.addEventListener('click', (e) => { const m = document.querySelector('.ay-more[open]'); if (m && (!m.contains(e.target) || (e.target.closest && e.target.closest('.ay-more-item')))) m.open = false; });
// The status bar tucks away while you scroll down and comes back as you scroll up (2026-11-15, the owner's shot of /you:
// the sticky bar sat over the card under it and cut "Add earnings"). It stays while its More menu is open, near the top
// and while the keyboard is in it. The page's refresh replaces the bar, so it is found again on every scroll.
(function () {
    if (typeof document === 'undefined' || !document.querySelector('.ay-bar')) return;
    let last = window.scrollY, ticking = false;
    const decide = () => {
        ticking = false;
        const bar = document.querySelector('.ay-bar');
        const y = window.scrollY, dy = y - last;
        if (!bar || Math.abs(dy) < 6) return;
        const keep = y < 120 || !!bar.querySelector(':focus-visible') || !!bar.querySelector('.ay-more[open]');
        bar.classList.toggle('is-tucked', !keep && dy > 0);
        last = y;
    };
    window.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(decide); } }, { passive: true });
    document.addEventListener('focusin', (e) => { const bar = document.querySelector('.ay-bar'); if (bar && bar.contains(e.target) && bar.querySelector(':focus-visible')) bar.classList.remove('is-tucked'); });
})();
