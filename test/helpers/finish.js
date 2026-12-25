'use strict';
/**
 * The end of a check()-based test file: teardown is a check of its own, so a rejected close counts as a
 * failure (done() then prints "N failed" and exits 1) instead of being swallowed after "all passed".
 * A setup failure (`fatal`) still closes what was opened, then exits 1 whatever the teardown did; its cause
 * goes straight to stderr, because boot.js captures console.* (a console.error here would print nothing).
 */
const { check, done } = require('./boot');

async function finish(t, fatal) {
    if (t) await check('teardown: the server and the database close', () => t.close());
    if (fatal) { process.stderr.write(`setup failed: ${(fatal && fatal.stack) || String(fatal)}\n`); process.exit(1); }
    done();
}

module.exports = { finish };
