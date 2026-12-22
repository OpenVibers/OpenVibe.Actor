'use strict';

/**
 * What a child on the assignment tree may use (plan 246): its tools, its files and its own budget. A child's grant
 * is checked against its parent's when the node is opened and is never widened afterwards:
 *
 *   - tools: names; a child may hold some of its parent's tools, never one its parent was not given;
 *   - files: relative paths or folders; each must sit inside one its parent was given ('.' is the whole place);
 *   - budget_usd: at most the parent's own cap and what is left of the root's budget, less what the parent's other
 *     open children hold.
 *
 * A missing list means "everything the parent had" (on a root: everything the task holds), so a child that asks
 * for nothing inherits its parent's tools and files exactly. A hand-off can only narrow. The budget is never
 * open-ended: a child that names none gets one concrete cap, what its parent can still give.
 *
 * A stored grant that cannot be read (a list that is not a list of names or relative paths, a budget that is not a
 * number of dollars) is no grant at all: nothing below it opens. Only a NULL column means "as its parent".
 *
 *   parse(asked)                            → { grant } | { error }   the shape a caller may ask for
 *   ofRow(row)                              → { grant } | { error }   what a stored node holds (nulls: as its parent)
 *   fold(rows)                              → { grant } | { error }   what the last node of a root-first chain holds
 *   narrow(parent, asked, { availableUsd }) → { grant } | { wider }   the child's grant, or what was wider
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

/** A stored list: null stays null ("as its parent"); anything that is not a clean list is unreadable (undefined). */
function storedList(value, clean, max) {
    if (value == null) return null;
    let arr = value;
    if (typeof arr === 'string') {
        try { arr = JSON.parse(arr); } catch { return undefined; }
    }
    if (!Array.isArray(arr) || arr.length > max) return undefined;
    const out = [];
    for (const item of arr) {
        const one = typeof item === 'string' ? clean(item) : null;
        if (one == null) return undefined;
        out.push(one);
    }
    return [...new Set(out)];
}

const toolName = (t) => (TOOL.test(t) ? t : null);

/** The grant a stored node holds (null columns: everything its own parent had). An unreadable column fails closed. */
function ofRow(row) {
    if (!row || typeof row !== 'object') return { error: 'the node holds no grant that can be read' };
    const tools = storedList(row.grant_tools, toolName, MAX_TOOLS);
    if (tools === undefined) return { error: 'the tools its line was given cannot be read' };
    const files = storedList(row.grant_files, cleanFile, MAX_FILES);
    if (files === undefined) return { error: 'the files its line was given cannot be read' };
    let budget = null;
    if (row.grant_budget_usd != null) {
        const raw = row.grant_budget_usd;
        const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return { error: 'the budget its line was given cannot be read' };
        budget = round(n);
    }
    return { grant: { tools, files, budget_usd: budget } };
}

/**
 * What the last node of a chain (root first) holds: each node narrows the one above it, and a NULL column (a root, or
 * a node from before plan 246) is "as its parent". Lists are intersected and budgets take the lowest, so a row that
 * claims more than an ancestor still holds no more than that ancestor.
 */
function fold(rows) {
    let tools = null;
    let files = null;
    let budget = null;
    for (const row of rows || []) {
        const read = ofRow(row);
        if (read.error) return read;
        const g = read.grant;
        if (g.tools) tools = tools ? g.tools.filter((t) => tools.includes(t)) : g.tools;
        if (g.files) files = files ? g.files.filter((f) => files.some((pf) => within(f, pf))) : g.files;
        if (g.budget_usd != null) budget = budget == null ? g.budget_usd : Math.min(budget, g.budget_usd);
    }
    return { grant: { tools, files, budget_usd: budget } };
}

// Dollars are kept to the micro-dollar, rounded down: an ask equal to the cap after rounding is not wider.
const EPS = 1e-9;
const floorUsd = (n) => Math.floor(Math.max(0, Number(n) || 0) * 1e6 + 1e-6) / 1e6;

/**
 * The child's grant under its parent's. `availableUsd` is what the parent can still give (its own cap and the root's
 * money left, less what its open children hold); with it, an omitted budget is that one concrete amount, never
 * "unlimited". Anything wider than the parent comes back in `wider`, in words a person reads, and nothing is granted.
 */
function narrow(parent, asked, { availableUsd = Infinity } = {}) {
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
    const available = Number(availableUsd);
    const capRaw = Math.min(p.budget_usd == null ? Infinity : p.budget_usd, Number.isNaN(available) ? 0 : available);
    const cap = Number.isFinite(capRaw) ? floorUsd(capRaw) : null;
    if (a.budget_usd != null && cap != null && a.budget_usd > cap + EPS) wider.push(`budget $${a.budget_usd} over the $${cap} its parent can give`);
    if (wider.length) return { wider };
    return {
        grant: {
            tools: a.tools || (p.tools ? p.tools.slice() : null),
            files: a.files || (p.files ? p.files.slice() : null),
            budget_usd: a.budget_usd != null ? a.budget_usd : cap,
        },
    };
}

module.exports = { parse, ofRow, fold, narrow, cleanFile, within, floorUsd, MAX_TOOLS, MAX_FILES };
