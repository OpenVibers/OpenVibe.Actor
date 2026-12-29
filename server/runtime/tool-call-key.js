'use strict';

// Object order is not part of a tool's input; array order and value types are.
function toolCallKey(name, args, raw) {
    const input = args ? JSON.stringify(args, (_, value) => (
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
            : value
    )) : String(raw);
    return `${name}|${input}`;
}

// Older checkpoints used insertion-order JSON. Combine their equivalent entries so
// restarting cannot give a repeated call another allowance. Malformed calls stay raw.
function restoreCounts(entries) {
    const counts = new Map();
    for (const [rawKey, n] of Array.isArray(entries) ? entries : []) {
        let key = String(rawKey);
        const split = key.indexOf('|');
        if (split >= 0) {
            try {
                const args = JSON.parse(key.slice(split + 1));
                if (args && typeof args === 'object' && !Array.isArray(args)) key = toolCallKey(key.slice(0, split), args);
            } catch { /* Keep the original key for a malformed call. */ }
        }
        counts.set(key, (counts.get(key) || 0) + (Number(n) || 0));
    }
    return counts;
}

module.exports = { toolCallKey, restoreCounts };
