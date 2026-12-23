'use strict';

/**
 * An installed Expert's receipt on its agent's page (plan 158, 12-23): which Expert and version the agent runs, when it
 * was installed, each thing the person said yes to, and a newer version that waits for their yes (until then nothing of
 * it is applied). It is read from the install record (agent_installs) and the very version agreed to, never from what
 * the agent says about itself. It names no input value, token or key.
 *
 *   load(s, owner, agentId)        → null (not from an Expert) | { error: true } | { inst, doc, shared, pending }
 *   panel(got, time)               the Trust tab's "Where it came from"
 *   notice(got)                    the line after an install (?installed=1)
 */
const bp = require('openvibe-sdk/agents/blueprint');
const blueprints = require('../agents/blueprints');
const { html } = require('../render/html');
const { askWords } = require('./expert-pages');
const { FLOOR_WORDS } = require('./agent-contacts-ui');

const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);

async function load(s, owner, agentId) {
    try {
        const inst = await blueprints.installOf(s, owner, agentId);
        if (!inst) return null;
        const version = Number(inst.version);
        const kept = await blueprints.versionOf(s, inst.blueprint_id, version);
        // Still shared with this person (not deleted, not made private): only then is its page a link.
        const shared = await blueprints.get(s, owner, inst.blueprint_id, { version });
        return { inst, version, doc: kept && kept.doc, shared: Boolean(shared), pending: inst.pending == null ? null : Number(inst.pending) };
    } catch (e) {
        // A failed read is said, never shown as "not from an Expert".
        return { error: true };
    }
}

/** What the person agreed to, in the install screen's own words (a key its version no longer names, as the key). */
function agreedWords(got) {
    const keys = parse(got.inst.agreed) || [];
    const asks = got.doc ? bp.asks(got.doc) : [];
    return keys.map((k) => {
        const a = asks.find((x) => x.key === k);
        return a ? askWords(a) : String(k);
    });
}

function panel(got, time) {
    if (!got) return '';
    if (got.error) {
        return html`<section class="pa-panel" id="expert" aria-labelledby="pa-expert-h"><h2 id="pa-expert-h">Where it came from</h2>
<p class="notice warn" role="status">Which Expert it came from could not be read just now. Try again in a minute.</p></section>`;
    }
    const name = (got.doc && got.doc.name) || 'An Expert';
    const id = got.inst.blueprint_id;
    const words = agreedWords(got);
    return html`<section class="pa-panel" id="expert" aria-labelledby="pa-expert-h"><h2 id="pa-expert-h">Where it came from</h2>
<p>Installed from ${got.shared ? html`<a href="/experts/${id}?version=${String(got.version)}">${name}</a>` : html`<b>${name}</b>`}, version ${String(got.version)}, ${time(got.inst.installed_at)}.</p>
${got.shared ? '' : html`<p class="pa-hint">Its author no longer shares it. Your agent keeps version ${String(got.version)} as it is.</p>`}
<h3 class="pa-sub">What you said yes to</h3>
${words.length ? html`<ul class="pa-notes">${words.map((w) => html`<li><p class="pa-note-text">${w}</p></li>`)}</ul>` : html`<p class="muted">Nothing beyond its instructions.</p>`}
<p class="pa-hint">It still asks you before ${Object.values(FLOOR_WORDS).join(', ')}, or posting as you.</p>
${got.pending != null && got.pending > got.version ? html`<p class="notice" role="status">Version ${String(got.pending)} is newer and waits for your yes. Until then this agent keeps version ${String(got.version)} and only what you said yes to above.</p>` : ''}
</section>`;
}

function notice(got) {
    if (!got || got.error) return '';
    return html`<p class="notice ok" role="status">Installed ${(got.doc && got.doc.name) || 'the Expert'}, version ${String(got.version)}. It may do only what you said yes to: <a href="?tab=trust#expert">see where it came from</a>.</p>`;
}

module.exports = { load, panel, notice, agreedWords };
