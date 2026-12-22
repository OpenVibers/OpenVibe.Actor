'use strict';

/**
 * What a child on the assignment tree may use (plan 246): its tools, its files and its own budget. A child's grant
 * is checked against its parent's when the node is opened and is never widened afterwards:
 *
 *   - tools: names; a child may hold some of its parent's tools, never one its parent was not given;
 *   - files: relative paths or folders; each must sit inside one its parent was given ('.' is the whole place);
 *   - budget_usd: at most the parent's own cap and what is left of the root's budget.
 *
 * A missing list means "everything the parent had" (on a root: everything the task holds), so a child that asks
 * for nothing inherits its parent's grant exactly. A hand-off can only narrow.
 *
 *   parse(asked)                        → { grant } | { error }        the shape a caller may ask for
 *   ofRow(row)                          → { tools, files, budget_usd } what a stored node holds
 *   narrow(parent, asked, { remainingUsd }) → { grant } | { wider }    the child's grant, or what was wider
 */

const path = require('path');

const TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TOOLS = 500;
const MAX_FILES = 64;
const MAX_FILE = 300;

const round = (n) => Math.round(Math.max(0, Number(n) || 0) * 1e6) / 1e6;

/** A relative path as one form: no leading './', no trailing '/', never absolute or climbing out with '..'. */
function cleanFile(value) {
    const raw = String(value == null ? '' : value);
    if (!raw || raw.length > MAX_FILE || /[\0-\x1f\\]/.test(raw) || raw.startsWith('/')) return null;
    const norm = path.posix.normalize(raw).replace(/\/+$/, '') || '.';
    if (norm === '..' || norm.startsWith('../') || norm.split('/').includes('..')) return null;
    return norm;
}

/** Is `child` the same as `parent` or inside it? */
const within = (child, parent) => parent === '.' || child === parent || child.startsWith(`${parent}/`);

/** The grant a caller asks for, checked for shape only. */
function parse(asked) {
    if (asked == null) return { grant: { tools: null, files: null, budget_usd: null } };
    if (typeof asked !== 'object' || Array.isArray(asked)) return { error: 'a grant is an object of tools, files and budget_usd' };
    let tools = null;
    if (asked.tools != null) {
        if (!Array.isArray(asked.tools) || asked.tools.length > MAX_TOOLS) return { error: `tools is a list of at most ${MAX_TOOLS} names` };
        const bad = asked.tools.find((t) => typeof t !== 'string' || !TOOL.test(t));
        if (bad !== undefined) return { error: `"${String(bad).slice(0, 60)}" is not a tool name` };
        tools = [...new Set(asked.tools)];
    }
    let files = null;
    if (asked.files != null) {
        if (!Array.isArray(asked.files) || asked.files.length > MAX_FILES) return { error: `files is a list of at most ${MAX_FILES} paths` };
        const clean = asked.files.map(cleanFile);
        const bad = clean.findIndex((f) => f == null);
        if (bad >= 0) return { error: `"${String(asked.files[bad]).slice(0, 60)}" is not a relative path inside the work` };
        files = [...new Set(clean)];
    }
    let budget = null;
    if (asked.budget_usd != null) {
        const n = Number(asked.budget_usd);
        if (typeof asked.budget_usd !== 'number' || !Number.isFinite(n) || n < 0) return { error: 'budget_usd is a number of dollars, 0 or more' };
        budget = round(n);
    }
    return { grant: { tools, files, budget_usd: budget } };
}

const list = (v) => {
    if (v == null) return null;
    const arr = typeof v === 'string' ? JSON.parse(v) : v;
    return Array.isArray(arr) ? arr.map(String) : null;
};

/** The grant a stored node holds (null lists: everything its own parent had). */
function ofRow(row) {
    return {
        tools: list(row && row.grant_tools),
        files: list(row && row.grant_files),
        budget_usd: row && row.grant_budget_usd != null ? round(row.grant_budget_usd) : null,
    };
}

/**
 * The child's grant under its parent's. `remainingUsd` is what the root has left (Infinity when the root has no
 * limit). Anything wider than the parent comes back in `wider`, in words a person reads, and nothing is granted.
 */
function narrow(parent, asked, { remainingUsd = Infinity } = {}) {
    const p = parent || { tools: null, files: null, budget_usd: null };
    const a = asked || { tools: null, files: null, budget_usd: null };
    const wider = [];
    if (a.tools && p.tools) {
        const held = new Set(p.tools);
        for (const t of a.tools) if (!held.has(t)) wider.push(`tool ${t}`);
    }
    if (a.files && p.files) {
        for (const f of a.files) if (!p.files.some((pf) => within(f, pf))) wider.push(`file ${f}`);
    }
    const cap = Math.min(p.budget_usd == null ? Infinity : p.budget_usd, Number.isFinite(remainingUsd) ? round(remainingUsd) : Infinity);
    if (a.budget_usd != null && a.budget_usd > cap) wider.push(`budget $${a.budget_usd} over the $${cap} its parent can give`);
    if (wider.length) return { wider };
    return {
        grant: {
            tools: a.tools || (p.tools ? p.tools.slice() : null),
            files: a.files || (p.files ? p.files.slice() : null),
            budget_usd: a.budget_usd != null ? a.budget_usd : p.budget_usd,
        },
    };
}

module.exports = { parse, ofRow, narrow, cleanFile, within, MAX_TOOLS, MAX_FILES };
