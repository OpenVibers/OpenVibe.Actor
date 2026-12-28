'use strict';

/**
 * The agent's routines on its Teach tab (plan item 310, teach/routines.js): every version of each routine its Link
 * replays without a model, newest first, with Approve on a version that waits for the person, and the repair on offer
 * after a step stopped as not found or ambiguous: the match an earlier version that worked had for that step, or one
 * the person writes. A repair is a new version that waits for Approve too; nothing here runs a routine.
 */
const { html } = require('../render/html');
const routines = require('../teach/routines');
const { when } = require('./teach-ui');

const SHOWN = 5; // versions shown before the rest fold away
const PER_PAGE = 10; // routines a page; older ones are on the next page, never dropped
const DOES = { click: 'Click', fill: 'Type', press: 'Press' };
const STOPPED = { not_found: 'it found nothing that matched', ambiguous: 'it matched more than one place' };

/** The page of routines a query asks for (?routines=2): a whole number from 1, else the first. */
const pageOf = (v) => (typeof v === 'string' && /^[1-9][0-9]{0,4}$/.test(v) ? Number(v) : 1);

/**
 * One page of the person's routines on this agent (ten, the latest first), each as teach/routines.list() says it.
 * → { items, page, more }: more is true when an older page has some.
 */
async function load(s, agent, page = 1) {
    const { names, more } = await routines.names(s, agent.owner, agent.id, { limit: PER_PAGE, offset: (page - 1) * PER_PAGE });
    // A routine whose versions went between the two reads (its agent or account deleted meanwhile) is not shown.
    const items = (await Promise.all(names.map((name) => routines.list(s, agent.owner, agent.id, name)))).filter((r) => r.versions.length);
    return { items, page, more };
}

/** The page of the tab a routine is on now (a repair moves it to the front: its new version is the latest kept). */
const pageWith = async (s, agent, name) => Math.floor((await routines.placeOf(s, agent.owner, agent.id, name)) / PER_PAGE) + 1;

/** The form field that brings the person back to the page of routines they pressed on. */
const pageField = (page) => (page > 1 ? html`<input type="hidden" name="page" value="${page}">` : '');

/** A step's match in words: each candidate's selectors (all on one element) joined by "+", the candidates by "or". */
const matchText = (match) => (match || []).map((c) => c.join(' + ')).join(' or ');
const sel = (match) => html`<code class="rt-sel">${matchText(match)}</code>`;

function stepLine(step) {
    const what = step.do === 'press' ? `${DOES.press} ${step.key}` : step.do === 'fill' ? `${DOES.fill} the ${step.input}` : DOES.click;
    return html`<li><b>${step.id}</b> · ${what}${step.match ? html` ${sel(step.match)}` : ''}${step.confirm ? ' · asks you first' : ''}</li>`;
}

/** What a repair version changed: the one step, its match before and after (what the person approves). */
function changeOf(v, versions) {
    if (v.repair_of == null || !v.repair_step) return null;
    const was = versions.find((x) => x.version === v.repair_of);
    const before = was && was.routine.steps.find((x) => x.id === v.repair_step);
    const after = v.routine.steps.find((x) => x.id === v.repair_step);
    if (!after) return null;
    return html`<p class="rt-change">Repair of v${v.repair_of}, step <b>${v.repair_step}</b>: ${before ? html`${sel(before.match)} → ` : ''}${sel(after.match)}</p>`;
}

function versionItem(agent, r, v, page) {
    const base = `/me/agents/${agent.id}/routines/${encodeURIComponent(r.name)}/${v.version}`;
    const state = v.state === 'proposed' ? 'Waiting for you' : v.version === r.current ? 'Approved · in use' : 'Approved';
    // Each version says its own site: one waiting may run somewhere else than the version in use, and Approve is for it.
    const inUse = r.versions.find((x) => x.version === r.current);
    const elsewhere = v.state === 'proposed' && inUse && inUse.routine.origin !== v.routine.origin;
    return html`<li class="rt-version${v.state === 'proposed' ? ' rt-waiting' : ''}"><p class="pa-note-text"><span class="tc-ver">v${v.version}</span> ${state}</p>
<p class="pa-note-meta">On <b class="rt-origin">${v.routine.origin}</b> · ${v.routine.steps.length} step${v.routine.steps.length === 1 ? '' : 's'} · kept ${when(v.created_at)}${v.worked ? html` · worked ${when(v.worked_at)}` : ''}</p>
${elsewhere ? html`<p class="pa-note-meta" role="note">Another site than v${inUse.version} in use, which runs on ${inUse.routine.origin}.</p>` : ''}
${changeOf(v, r.versions)}
<details class="rt-steps"><summary>Its steps</summary><ol>${v.routine.steps.map(stepLine)}</ol></details>
${v.state === 'proposed' ? html`<form method="post" action="${base}/approve" class="rt-form">${pageField(page)}<button type="submit" class="pa-btn pa-primary rt-btn">Approve v${v.version}</button> <span class="pa-note-meta">to run on ${v.routine.origin}</span></form>` : ''}</li>`;
}

/** The repair on offer for the version in use: the step that stopped, and the two ways to give it a new match. */
function repairBox(agent, r, page) {
    const o = r.repair;
    if (!o) return '';
    const action = `/me/agents/${agent.id}/routines/${encodeURIComponent(r.name)}/${o.version}/repair`;
    const waiting = r.versions.find((v) => v.state === 'proposed' && v.repair_of === o.version && v.repair_step === o.step);
    const many = o.hold === 'ambiguous' && o.counts ? Math.max(...o.counts) : 0;
    return html`<div class="rt-repair" role="status"><p class="pa-note-text">Step <b>${o.step}</b> stopped in v${o.version}: ${STOPPED[o.hold]}${many > 1 ? ` (${many} places)` : ''}.</p>
<p class="pa-note-meta">It looked for ${sel(o.match)}. A repair makes v${Math.max(...r.versions.map((x) => x.version)) + 1} with only this step changed, and it runs only after you approve it.</p>
${waiting ? html`<p class="pa-note-meta">v${waiting.version} repairs this step and waits for you below.</p>` : ''}
${o.earlier ? html`<form method="post" action="${action}" class="rt-form">${pageField(page)}<input type="hidden" name="step" value="${o.step}"><input type="hidden" name="from" value="${o.earlier.version}">
<button type="submit" class="pa-btn rt-btn">Use what worked in v${o.earlier.version}</button> <span class="pa-note-meta">${sel(o.earlier.match)}</span></form>` : ''}
<form method="post" action="${action}" class="rt-form rt-own">${pageField(page)}<input type="hidden" name="step" value="${o.step}">
<label>A new selector <input name="selector" maxlength="300" required autocomplete="off" spellcheck="false" placeholder="button.save"></label>
<button type="submit" class="pa-btn rt-btn">Repair</button></form></div>`;
}

function routineItem(agent, r, page) {
    // The site of the version in use (each version below says its own); before one is approved, the newest one's.
    const shown = r.versions.find((v) => v.version === r.current) || r.versions[0];
    return html`<li class="rt-routine"><h3 class="pa-sub">${r.name}</h3><p class="pa-note-meta">On ${shown.routine.origin}${r.current ? html` · v${r.current} in use` : ' · none approved yet'}</p>
${repairBox(agent, r, page)}
<ul class="rt-versions" aria-label="${r.name}: versions">${r.versions.slice(0, SHOWN).map((v) => versionItem(agent, r, v, page))}</ul>
${r.versions.length > SHOWN ? html`<details class="rt-older"><summary>${r.versions.length - SHOWN} older</summary><ul class="rt-versions">${r.versions.slice(SHOWN).map((v) => versionItem(agent, r, v, page))}</ul></details>` : ''}</li>`;
}

/** Where a page of routines is on the tab. */
const pageUrl = (agent, page) => `/me/agents/${agent.id}?tab=teach${page > 1 ? `&routines=${page}` : ''}#routines`;

/**
 * The section: nothing when the agent has no routine; a plain line when they could not be read (never "none"). Ten
 * routines a page, the latest first, with a link to the older ones, so none (nor what waits on it) drops off the tab.
 */
function section(agent, got) {
    if (got && !got.items.length && got.page === 1) return '';
    const nav = got && (got.page > 1 || got.more) ? html`<nav class="rt-pages" aria-label="Pages of routines">${got.page > 1 ? html`<a class="pa-btn rt-btn" href="${pageUrl(agent, got.page - 1)}">Newer routines</a> ` : ''}${got.more ? html`<a class="pa-btn rt-btn" href="${pageUrl(agent, got.page + 1)}">Older routines</a>` : ''}</nav>` : '';
    return html`<section class="pa-panel" id="routines" aria-labelledby="rt-h"><h2 id="rt-h">Its routines</h2>
<p class="pa-hint">Steps its Link repeats on one site without a model. A new version runs only after you approve it, and earlier versions stay.</p>
${got ? html`${got.items.length ? html`<ul class="rt-list">${got.items.map((r) => routineItem(agent, r, got.page))}</ul>` : html`<p class="pa-note-meta">No routines on this page.</p>`}${nav}` : html`<p role="alert">Its routines could not be loaded just now. Reload the page to try again.</p>`}</section>`;
}

/**
 * The match a page repair asks for: the one selector the person wrote, or the step's match in the earlier version they
 * picked (read here, never sent by the page). Only an approved version that worked, older than the one that stopped,
 * with the same step doing the same thing. → { match } or { error, status }
 */
function repairMatch(r, version, body = {}) {
    const step = String(body.step || '');
    if (body.from === undefined) {
        const own = String(body.selector || '').trim();
        return own ? { step, match: [[own]] } : { error: 'Write the selector it should use.', status: 422 };
    }
    const from = r.versions.find((v) => String(v.version) === String(body.from));
    const stopped = r.versions.find((v) => v.version === version);
    const at = stopped && stopped.routine.steps.find((x) => x.id === step);
    const then = from && from.state === 'approved' && from.worked && from.version < version && at && from.routine.steps.find((x) => x.id === step && x.do === at.do && x.match);
    return then ? { step, match: then.match } : { error: 'That earlier version has no match for this step that worked.', status: 409 };
}

module.exports = { load, section, repairMatch, matchText, pageOf, pageUrl, pageWith };
