'use strict';

/**
 * link_terms: link the OpenVibe registry terms a post or message names (plan-link-graph-1218,
 * piece 6: a tool so Actor and Codes write linked posts). It reads the public registry
 * (GET /api/v1/terms → { version, terms }), compiles it once per version with the shared
 * linker and returns the linked HTML or text spans plus the terms mentioned as schema.org
 * DefinedTerm entries (for the page's `mentions` JSON-LD). The rules are the linker's own:
 * our pages only, the first mention in a section, one link per ~60 words, never inside
 * quotes, code, existing links, headings or data-ov-noterms.
 */
const OVTerms = require('openvibe-shared/ov-terms');

const MAX_HTML = 60_000;
const MAX_TEXT = 10_000;
const MAX_TERMS = 10_000;
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const MAX_ALIASES = 32;
const MAX_ALIAS_CHARS = 200;
const MAX_FIELD_CHARS = { id: 120, label: 200, url: 500, summary: 1200, site: 120, kind: 40 };
const TTL_MS = 5 * 60_000;
const registries = new Map();   // registry URL → { version, matcher, at }

/** Read a JSON response while capping bytes before buffering/parsing the whole body. */
async function readJsonBounded(res, maxBytes) {
    const declared = Number(res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`the terms registry answered more than ${maxBytes} bytes`);
    }
    if (res && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.byteLength) continue;
                total += value.byteLength;
                if (total > maxBytes) {
                    try { await reader.cancel(); } catch { /* */ }
                    throw new Error(`the terms registry answered more than ${maxBytes} bytes`);
                }
                chunks.push(Buffer.from(value));
            }
        } finally {
            try { reader.releaseLock(); } catch { /* */ }
        }
        return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    }
    if (res && typeof res.arrayBuffer === 'function') {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > maxBytes) throw new Error(`the terms registry answered more than ${maxBytes} bytes`);
        return JSON.parse(buf.toString('utf8'));
    }
    return res.json();
}

function validTerm(t) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
    for (const [key, max] of Object.entries(MAX_FIELD_CHARS)) {
        const value = t[key];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'string' || value.length > max) return false;
    }
    if (t.aliases !== undefined && t.aliases !== null) {
        if (!Array.isArray(t.aliases) || t.aliases.length > MAX_ALIASES) return false;
        for (const alias of t.aliases) {
            if (typeof alias !== 'string' || alias.length > MAX_ALIAS_CHARS) return false;
        }
    }
    return true;
}

function fail(message) {
    return { text: JSON.stringify({ error: message }), isError: true };
}

async function loadRegistry(ctx) {
    const url = `${String(ctx.config.networkUrl).replace(/\/+$/, '')}/api/v1/terms`;
    const hit = registries.get(url);
    if (hit && Date.now() - hit.at < TTL_MS) return hit;
    const headers = { accept: 'application/json' };
    if (hit && hit.version) headers['if-none-match'] = `"${hit.version}"`;
    const res = await (ctx.fetch || globalThis.fetch)(url, { headers, signal: ctx.signal });
    if (res.status === 304 && hit) { hit.at = Date.now(); return hit; }
    if (!res.ok) throw new Error(`the terms registry answered ${res.status}`);
    const body = await readJsonBounded(res, MAX_REGISTRY_BYTES);
    if (!body || typeof body.version !== 'string' || !body.version || body.version.length > 120 || !Array.isArray(body.terms) || body.terms.length > MAX_TERMS || !body.terms.every(validTerm)) {
        throw new Error('the terms registry answered an unexpected document');
    }
    const entry = { version: body.version, matcher: OVTerms.compile(body.terms, { version: body.version }), at: Date.now() };
    registries.set(url, entry);
    return entry;
}

module.exports = {
    name: 'link_terms',
    description: 'Link OpenVibe registry terms (sites, features, docs, tools, wiki pages) in a post\'s HTML or a message\'s plain text. Returns the linked output and the mentioned terms as schema.org DefinedTerm entries for JSON-LD. Quotes, code and existing links are never changed.',
    input: {
        type: 'object',
        properties: {
            html: { type: 'string', description: 'Sanitized HTML to link (give html or text, not both)' },
            text: { type: 'string', description: 'Plain text line to link (give html or text, not both)' },
            self: { type: 'string', description: 'The page path or URL; a link to the page\'s own subject is skipped' },
        },
        additionalProperties: false,
    },
    scope: 'public',
    needs: { files: 'none', network: true },
    connector: 'openvibe',
    costUsd: 0,
    timeoutMs: 15_000,
    available: (ctx) => Boolean(ctx.config && ctx.config.networkUrl),
    async run(input, ctx) {
        const html = typeof input.html === 'string' ? input.html : '';
        const text = typeof input.text === 'string' ? input.text : '';
        if (Boolean(html) === Boolean(text)) return fail('give either html or text, once');
        if (html.length > MAX_HTML) return fail(`html is longer than ${MAX_HTML} characters`);
        if (text.length > MAX_TEXT) return fail(`text is longer than ${MAX_TEXT} characters`);
        const self = typeof input.self === 'string' && input.self.trim() ? input.self.trim() : null;
        try {
            const entry = await loadRegistry(ctx);
            if (html) {
                const out = OVTerms.linkHtml(html, { matcher: entry.matcher, self });
                const data = { html: out.html, mentions: OVTerms.jsonLd(out.mentions) };
                return { text: JSON.stringify(data), data };
            }
            const spans = OVTerms.linkText(text, { matcher: entry.matcher, self });
            const seen = new Map();
            for (const span of spans) if (span.term && !seen.has(span.term.id)) seen.set(span.term.id, span.term);
            const data = { spans, mentions: OVTerms.jsonLd([...seen.values()]) };
            return { text: JSON.stringify(data), data };
        } catch (err) {
            return fail(`terms could not be linked: ${String((err && err.message) || err).slice(0, 180)}`);
        }
    },
};
