'use strict';

/**
 * link_terms: link the OpenVibe registry terms a post or message names (plan-link-graph-1218,
 * piece 6: a tool so Actor and Codes write linked posts). The registry reader and the link rules
 * are the shared server-side linker's (openvibe-shared/ov-terms-linker: bounded, ETag, last good
 * copy, quotes/code/links/URLs/@handles untouched); Actor only says what the prose is: the page's
 * own subject (`self`), whether it is public, and a short message (text) gets at most one link.
 */
const { createLinker } = require('openvibe-shared/ov-terms-linker');

const MAX_HTML = 60_000;
const MAX_TEXT = 10_000;
const linkers = new Map();   // registry endpoint → { fetch, linker }

function fail(message) {
    return { text: JSON.stringify({ error: message }), isError: true };
}

function escapeText(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function linkerFor(ctx) {
    const url = String(ctx.config.networkInternalUrl || ctx.config.networkUrl);
    const fetchImpl = ctx.fetch || globalThis.fetch;
    const hit = linkers.get(url);
    if (hit && hit.fetch === fetchImpl) return hit.linker;
    if (hit) hit.linker.close();
    const linker = createLinker({ url, site: 'actor', fetch: fetchImpl, drill: Boolean(ctx.config.drill), log: ctx.log || console });
    linkers.set(url, { fetch: fetchImpl, linker });
    return linker;
}

module.exports = {
    name: 'link_terms',
    description: 'Link OpenVibe registry terms (sites, features, docs, tools, wiki pages) in a post\'s HTML or a message\'s plain text. Returns the linked HTML and the mentioned terms as schema.org DefinedTerm entries for JSON-LD. Quotes, code, links, URLs and @handles are never changed; a private page comes back unchanged.',
    input: {
        type: 'object',
        properties: {
            html: { type: 'string', description: 'Sanitized HTML of a post to link (give html or text, not both)' },
            text: { type: 'string', description: 'A short plain-text message to link, at most one link (give html or text, not both)' },
            self: { type: 'string', description: 'The page\'s own subject (term id, path or URL); it is never linked' },
            public: { type: 'boolean', description: 'false for a private or unlisted page: nothing is linked' },
        },
        additionalProperties: false,
    },
    scope: 'public',
    needs: { files: 'none', network: true },
    connector: 'openvibe',
    costUsd: 0,
    timeoutMs: 15_000,
    available: (ctx) => Boolean(ctx.config && (ctx.config.networkInternalUrl || ctx.config.networkUrl)),
    async run(input, ctx) {
        const html = typeof input.html === 'string' ? input.html : '';
        const text = typeof input.text === 'string' ? input.text : '';
        if (Boolean(html) === Boolean(text)) return fail('give either html or text, once');
        if (html.length > MAX_HTML) return fail(`html is longer than ${MAX_HTML} characters`);
        if (text.length > MAX_TEXT) return fail(`text is longer than ${MAX_TEXT} characters`);
        const self = typeof input.self === 'string' && input.self.trim() ? input.self.trim() : null;
        const options = { self, public: input.public !== false, short: Boolean(text) };
        const linker = linkerFor(ctx);
        // The shared link() never waits on the network: until the registry has answered once, wait for that one
        // read here, so a failed registry is the tool's error and never a silently unlinked "done".
        if (options.public && linker.state().fetchedAt == null) await linker.refresh();
        if (options.public && linker.state().fetchedAt == null) return fail('terms could not be linked: the terms registry is unavailable');
        const out = linker.link(html || escapeText(text), options);
        const data = { html: out.html, mentions: linker.jsonLd(out.mentions) };
        return { text: JSON.stringify(data), data };
    },
};
