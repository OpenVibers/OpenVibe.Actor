(function () {
    'use strict';
    if (!document.querySelector('[data-actor-page]')) return;
    const $ = s => document.querySelector(s);
    if (document.querySelector('[data-ov-machines]') && !window.OpenVibeMachines) {
        const picker = document.createElement('script');
        picker.src = '/shared/machines.js';
        picker.defer = true;
        document.head.append(picker);
    }
    const api = '/api/v1/me/actor';
    // latest: the number of the last page read asked for, or of the last change asked for. A reply to an older read is dropped,
    // whichever order the replies come back in: a 15 s poll that left before you answered an Ask, and came back after the
    // answer's own refresh, put "Waiting for you" and the old spend back on the page.
    let controlling = false, polling = false, latest = 0, oldFrame = null, cursor = null;
    function notice(text, error) { const n = $('#ay-notice'); if (n) { n.textContent = text; n.classList.toggle('ay-error', !!error); } }
    // An error stands by what failed (plan 55): the form it came from (the docked composer's own note line), the row of
    // the button, the switch or the screen. The notice at the top was far from the composer and the sheets. One error at
    // a time; the next action clears it, and the page's refresh keeps a section that shows one.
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
        if (body !== undefined || (method && method !== 'GET')) latest++;
        const r = await fetch(api + path, { method: method || (body === undefined ? 'GET' : 'POST'), credentials: 'same-origin', headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        const value = await r.json();
        if (!r.ok) throw new Error(value.detail || 'That step could not be completed. Please try again.');
        return value;
    }
    // Where the keyboard is inside a card, as a selector the new card answers too (the same Ask's same button, the same field).
    const KEYS = ['id','data-answer-form','data-answer','data-decline','data-text','data-action','data-jump','data-edit-goal','data-goal-toggle','data-lane','data-brain','name'];
    const quote = v => '"' + String(v).replace(/["\\]/g, '\\$&') + '"';
    function placeOf(card, el) {
        if (!el || el === card || !card.contains(el)) return null;
        const parts = [];
        for (let n = el; n && n !== card; n = n.parentElement) {
            const own = KEYS.filter(k => n.hasAttribute(k)).map(k => '[' + k + '=' + quote(n.getAttribute(k)) + ']').join('');
            if (own) parts.unshift(own);
        }
        return { selector: parts.join(' '), typed: 'value' in el && !/^(checkbox|radio|button|submit)$/i.test(el.type || '') ? el.value : null };
    }
    function keepFocus(next, place) {
        let again = place.selector ? next.querySelector(place.selector) : null;
        if (again && place.typed != null && 'value' in again && !again.value) again.value = place.typed;
        // What had the keyboard is gone (the Ask was answered): the card that held it takes it, so it does not fall to the page.
        if (!again) { next.setAttribute('tabindex', '-1'); again = next; }
        again.focus({ preventScroll: true });
    }
    async function refresh(poll) {
        if (document.querySelector('dialog[open]') || controlling || !document.querySelector('[data-actor-page]')) return;
        if (poll && polling) return;
        const mine = ++latest;
        if (poll) polling = true;
        try {
            const r = await fetch('/you?fragment=1', { credentials: 'same-origin' });
            if (!r.ok) return;
            const html = await r.text();
            if (mine !== latest || controlling || document.querySelector('dialog[open]')) return;
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const active = document.activeElement;
            for (const id of ['ay-header','ay-now','ay-asks','ay-today','ay-review','ay-goals','ay-replies','ay-brain']) {
                const current = document.getElementById(id), next = doc.getElementById(id);
                if (current && current.querySelector('.ay-msg')) continue;
                // The bar keeps its place: tucked away stays tucked away while you read (2026-11-15).
                if (current && next && current.classList.contains('is-tucked')) next.classList.add('is-tucked');
                if (current && next) { const place = placeOf(current, active); current.replaceWith(next); if (place) keepFocus(next, place); }
            }
            window.OpenVibeKitWeb?.enhance(document);
        } finally { if (poll) polling = false; }
    }
    const handle = fn => async ev => { try { await fn(ev); } catch (err) { fail(err, ev.target); } };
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
        if (b.dataset.action) { await request('/' + b.dataset.action, {}); await refresh(); }
        else if (b.hasAttribute('data-rename')) { const name = window.prompt('Your Actor’s name', $('.ay-name-button').textContent); if (name) { await request('', { name }, 'PATCH'); await refresh(); } }
        else if (b.dataset.jump) document.getElementById(b.dataset.jump)?.scrollIntoView({ behavior:'smooth' });
        else if (b.dataset.answer || b.dataset.decline) { controlling = false; await request('/asks/' + (b.dataset.answer || b.dataset.decline) + (b.dataset.decline ? '/decline' : '/answer'), { text: b.dataset.text || '' }); await refresh(); }
        else if (b.hasAttribute('data-sign-in') || b.hasAttribute('data-take')) await take();
        else if (b.hasAttribute('data-back')) { await request('/computer/back', {}); controlling = false; notice('Your Actor has the screen again.'); await refresh(); }
        else if (b.hasAttribute('data-fullscreen')) await $('.ay-screen')?.requestFullscreen();
        else if (b.dataset.key && controlling) await input({ action:'key', keys:b.dataset.key });
        else if (b.dataset.lane) await edit(null,b.dataset.lane);
        else if (b.dataset.editGoal) await edit(JSON.parse(b.dataset.goal));
        else if (b.hasAttribute('data-delete-goal')) { if (window.confirm('Delete this goal?')) { await request('/goals/' + $('#ay-goal-form').elements.id.value, undefined, 'DELETE'); $('#ay-goal-editor').close(); await refresh(); } }
        else if (b.dataset.brain) { const id = $('#ay-brain-goal').value; await request(id ? '/goals/' + id : '', id ? { brain_override:b.dataset.brain } : { brain:b.dataset.brain }, 'PATCH'); $('#ay-brain').close(); notice('From the next step.'); await refresh(); }
        else if (b.hasAttribute('data-sites')) await showSites();
        else if (b.dataset.signOut) { await request('/sites/' + encodeURIComponent(b.dataset.signOut),undefined,'DELETE'); await showSites(); }
        else if (b.hasAttribute('data-computer-time')) { const h=await request('/computer-log'); const list=document.createElement('ul'); for(const row of h.sessions) { const li=document.createElement('li'); li.textContent=new Date(row.timings.created_at).toLocaleDateString()+' · '+Math.ceil(row.usage.desk_seconds/60)+' minutes'; list.append(li); } $('#ay-computer-time').replaceChildren(list); if(!h.sessions.length) $('#ay-computer-time').textContent='No computer time yet.'; }
        else if (b.hasAttribute('data-history')) { const h = await request('/computer-log'); $('#ay-history').textContent = h.actions.map(x => new Date(x.at).toLocaleTimeString() + ' · ' + (x.actor.kind === 'person' ? 'You took over' : x.actor.kind === 'ai' ? 'Handed back to your Actor' : 'Control ended')).join('\n') || 'No take-overs yet.'; }
        else if (b.hasAttribute('data-earlier')) { const before=cursor || b.dataset.before; const result = await request('/journal?limit=100' + (before ? '&before=' + encodeURIComponent(before) : '')); cursor = result.next_cursor; const list = document.createElement('ul'); for (const j of result.items) { const li = document.createElement('li'); li.textContent = new Date(j.created_at).toLocaleString() + ' · ' + j.text; list.append(li); } b.before(list); b.hidden = !result.next_cursor || !result.items.length; }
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
        else if (f.getAttribute('id') === 'ay-earn') { await request('/earnings',{text:fields.get('text'),usd:Number(fields.get('usd')),confirmed:fields.get('confirmed')==='on'}); f.reset(); notice('Earnings added.'); location.reload(); }
        else if (f.getAttribute('id') === 'ay-computer-form') { const kind=fields.get('kind'); await request('',{computer:{kind,...(kind==='link'?{machine_id:fields.get('machine_id')}:{})}},'PATCH'); notice('Computer saved.'); await refresh(); }
        else if (f.getAttribute('id') === 'ay-type' && controlling) { const text=fields.get('text'); f.reset(); await input({action:'type',text}); }
        else if (f.dataset.answerForm) { await request('/asks/' + f.dataset.answerForm + '/answer',{text:fields.get('text')}); await refresh(); }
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
    const poll=setInterval(() => { if (!document.querySelector('[data-actor-page]')) return clearInterval(poll); if (!document.hidden) refresh(true).catch(()=>{}); },15000);
    const frames=setInterval(async () => {
        const img=$('#ay-screen'); if (!document.querySelector('[data-actor-page]')) return clearInterval(frames); if (!img || document.hidden) return;
        try { const r=await fetch(api+'/computer/still',{credentials:'same-origin'}); if(!r.ok)return; const next=URL.createObjectURL(await r.blob()); img.src=next; if(oldFrame)URL.revokeObjectURL(oldFrame); oldFrame=next; } catch {}
    },2000);
})();
// More (the status bar): it closes when one of its items is chosen, or on a press anywhere else.
document.addEventListener('click', (e) => { const m = document.querySelector('.ay-more[open]'); if (m && (!m.contains(e.target) || (e.target.closest && e.target.closest('.ay-more-item')))) m.open = false; });
// The status bar tucks away while you scroll down and comes back as you scroll up (2026-11-15, the owner's shot of /you:
// the sticky bar sat over the card under it and cut "Add earnings"). It stays while its More menu is open, near the top
// and while the keyboard is in it. The page's refresh replaces the bar, so it is found again on every scroll.
(function () {
    if (!document.querySelector('.ay-bar')) return;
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
