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

/**
 * A soul being written (create or edit), kept apart from the legacy read handling above: only JSON null
 * clears. A soul object, or the JSON text of one (an old export shape), must validate against the installed
 * SDK; blank text, the text 'null', scalars and arrays are refused with a reason, never read as "no soul" —
 * so a stray empty field can never erase a valid soul, and what is stored is always what is reported.
 *
 *   soulForWrite(value) -> { soul: object|null, error: string|null }
 */
const NOT_A_SOUL = 'soul must be a soul object, or null to clear it.';
function soulForWrite(value) {
    if (value === null) return { soul: null, error: null };
    let parsed = value;
    if (typeof value === 'string') {
        if (!value.trim()) return { soul: null, error: NOT_A_SOUL };
        try { parsed = JSON.parse(value); } catch { return { soul: null, error: 'soul is not readable JSON.' }; }
    }
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return { soul: null, error: NOT_A_SOUL };
    let v;
    try { v = soulSdk.validate(parsed); } catch (e) { return { soul: null, error: String((e && e.message) || e).slice(0, 300) }; }
    if (!v.ok) return { soul: null, error: soulErrorOf(v) };
    return { soul: parsed, error: null };
}

module.exports = { classifySoul, parseSoul, soulErrorOf, soulForWrite };
