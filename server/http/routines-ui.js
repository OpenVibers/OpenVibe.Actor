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
const DOES = { click: 'Click', fill: 'Type', press: 'Press' };
const STOPPED = { not_found: 'it found nothing that matched', ambiguous: 'it matched more than one place' };

/** The person's routines on this agent (up to ten, the latest first), each as teach/routines.list() says it. */
async function load(s, agent) {
    const names = await routines.names(s, agent.owner, agent.id);
    // A routine whose versions went between the two reads (its agent or account deleted meanwhile) is not shown.
    return (await Promise.all(names.map((name) => routines.list(s, agent.owner, agent.id, name)))).filter((r) => r.versions.length);
}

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

function versionItem(agent, r, v) {
    const base = `/me/agents/${agent.id}/routines/${encodeURIComponent(r.name)}/${v.version}`;
    const state = v.state === 'proposed' ? 'Waiting for you' : v.version === r.current ? 'Approved · in use' : 'Approved';
    return html`<li class="rt-version${v.state === 'proposed' ? ' rt-waiting' : ''}"><p class="pa-note-text"><span class="tc-ver">v${v.version}</span> ${state}</p>
<p class="pa-note-meta">${v.routine.steps.length} step${v.routine.steps.length === 1 ? '' : 's'} · kept ${when(v.created_at)}${v.worked ? html` · worked ${when(v.worked_at)}` : ''}</p>
${changeOf(v, r.versions)}
<details class="rt-steps"><summary>Its steps</summary><ol>${v.routine.steps.map(stepLine)}</ol></details>
${v.state === 'proposed' ? html`<form method="post" action="${base}/approve" class="rt-form"><button type="submit" class="pa-btn pa-primary rt-btn">Approve v${v.version}</button></form>` : ''}</li>`;
}

/** The repair on offer for the version in use: the step that stopped, and the two ways to give it a new match. */
function repairBox(agent, r) {
    const o = r.repair;
    if (!o) return '';
    const action = `/me/agents/${agent.id}/routines/${encodeURIComponent(r.name)}/${o.version}/repair`;
    const waiting = r.versions.find((v) => v.state === 'proposed' && v.repair_of === o.version && v.repair_step === o.step);
    const many = o.hold === 'ambiguous' && o.counts ? Math.max(...o.counts) : 0;
    return html`<div class="rt-repair" role="status"><p class="pa-note-text">Step <b>${o.step}</b> stopped in v${o.version}: ${STOPPED[o.hold]}${many > 1 ? ` (${many} places)` : ''}.</p>
<p class="pa-note-meta">It looked for ${sel(o.match)}. A repair makes v${Math.max(...r.versions.map((x) => x.version)) + 1} with only this step changed, and it runs only after you approve it.</p>
${waiting ? html`<p class="pa-note-meta">v${waiting.version} repairs this step and waits for you below.</p>` : ''}
${o.earlier ? html`<form method="post" action="${action}" class="rt-form"><input type="hidden" name="step" value="${o.step}"><input type="hidden" name="from" value="${o.earlier.version}">
<button type="submit" class="pa-btn rt-btn">Use what worked in v${o.earlier.version}</button> <span class="pa-note-meta">${sel(o.earlier.match)}</span></form>` : ''}
<form method="post" action="${action}" class="rt-form rt-own"><input type="hidden" name="step" value="${o.step}">
<label>A new selector <input name="selector" maxlength="300" required autocomplete="off" spellcheck="false" placeholder="button.save"></label>
<button type="submit" class="pa-btn rt-btn">Repair</button></form></div>`;
}

function routineItem(agent, r) {
    const newest = r.versions[0];
    return html`<li class="rt-routine"><h3 class="pa-sub">${r.name}</h3><p class="pa-note-meta">On ${newest.routine.origin}${r.current ? html` · v${r.current} in use` : ' · none approved yet'}</p>
${repairBox(agent, r)}
<ul class="rt-versions" aria-label="${r.name}: versions">${r.versions.slice(0, SHOWN).map((v) => versionItem(agent, r, v))}</ul>
${r.versions.length > SHOWN ? html`<details class="rt-older"><summary>${r.versions.length - SHOWN} older</summary><ul class="rt-versions">${r.versions.slice(SHOWN).map((v) => versionItem(agent, r, v))}</ul></details>` : ''}</li>`;
}

/** The section: nothing when the agent has no routine; a plain line when they could not be read (never "none"). */
function section(agent, list) {
    if (Array.isArray(list) && !list.length) return '';
    return html`<section class="pa-panel" id="routines" aria-labelledby="rt-h"><h2 id="rt-h">Its routines</h2>
<p class="pa-hint">Steps its Link repeats on one site without a model. A new version runs only after you approve it, and earlier versions stay.</p>
${list ? html`<ul class="rt-list">${list.map((r) => routineItem(agent, r))}</ul>` : html`<p role="alert">Its routines could not be loaded just now. Reload the page to try again.</p>`}</section>`;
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

module.exports = { load, section, repairMatch, matchText };
