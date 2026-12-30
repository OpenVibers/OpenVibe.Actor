'use strict';

/**
 * What a result is looking at, by name (item 16): a file, a window, a page. The name is the owner's: it goes to their
 * own Day journal (the Now card) and nowhere else. It rides under this symbol key, which JSON.stringify never
 * writes, so no tool text, task event, stream frame, script value or shared page can carry it by accident; an
 * object spread keeps it, so it reaches the journal through the run's own emit.
 */
const WATCHING = Symbol('actor.watching');

/** The machine's watching name, clamped to the display fields; null when it names nothing. */
function watchingOf(w) {
    if (!w || typeof w !== 'object' || typeof w.label !== 'string' || !w.label.trim()) return null;
    return { surface: String(w.surface || '').slice(0, 20), label: w.label.slice(0, 200), detail: String(w.detail || '').slice(0, 300) };
}

/** `obj` with its watching name attached under the symbol (unchanged when there is none). */
function withWatching(obj, w) {
    const watching = watchingOf(w);
    if (watching && obj && typeof obj === 'object') obj[WATCHING] = watching;
    return obj;
}

module.exports = { WATCHING, watchingOf, withWatching };
