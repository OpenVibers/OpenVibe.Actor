'use strict';

/**
 * The one soul classification (W8 follow-up): personal agents and SDK contacts read the same stored soul
 * column, so "no soul", "valid soul" and "stranded soul" must mean the same thing on both APIs.
 *
 *   classifySoul(value) -> { state: 'none'|'ok'|'invalid', parsed, error }
 *
 * Legacy values are classified, not guessed: absent, blank and the literal 'null' are no soul at all; a
 * bare scalar (number/boolean) or unparseable text is invalid and named; anything else must parse and
 * validate against the installed soul SDK. An invalid soul never reaches a prompt, but it is preserved
 * verbatim in storage until explicitly replaced with a validated one or cleared.
 */
const soulSdk = require('openvibe-sdk/agents/soul');

// A soul is jsonb, which arrives parsed from PostgreSQL and as text in a fixture or an old export.
const parseSoul = (v) => {
    if (v == null) return null;
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { return null; }
};

const soulErrorOf = (v) => (v && v.errors && v.errors[0] ? `${v.errors[0].at}: ${v.errors[0].why}` : 'soul is invalid.');

function classifySoul(value) {
    if (value == null) return { state: 'none', parsed: null, error: null };
    if (typeof value === 'string' && !value.trim()) return { state: 'none', parsed: null, error: null };
    if (typeof value === 'string' && value.trim() === 'null') return { state: 'none', parsed: null, error: null };
    if (typeof value === 'number' || typeof value === 'boolean') return { state: 'invalid', parsed: null, error: 'soul is not readable JSON.' };
    const parsed = parseSoul(value);
    if (parsed == null) return { state: 'invalid', parsed: null, error: 'soul is not readable JSON.' };
    let v;
    try {
        v = soulSdk.validate(parsed);
    } catch (e) {
        return { state: 'invalid', parsed, error: String((e && e.message) || e).slice(0, 300) };
    }
    if (!v.ok) return { state: 'invalid', parsed, error: soulErrorOf(v) };
    return { state: 'ok', parsed, error: null };
}

module.exports = { classifySoul, parseSoul, soulErrorOf };
