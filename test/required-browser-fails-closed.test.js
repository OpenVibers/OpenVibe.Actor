'use strict';
// A required browser run fails closed without a browser. The chrome tests that did not go through
// test/helpers/chrome.js's needChrome used to skip (exit 0) on a Chromeless runner even under
// OV_REQUIRE_BROWSER=1 — actor-plan-card.test.js did so at its browser guard while its lane passed, and
// its skip line was not one the runner recognises, so it counted as a pass, not a skip. OV_SKIP_BROWSER=1
// stands in for a missing Chrome, so this runs on any machine. Every file below is spawned once with the
// requirement set; actor-plan-card is also spawned without it, to prove its ordinary run still stops at the
// guard with a recognised skip (the other files' ordinary skip lines were already recognised, and their
// ordinary runs are covered by the suite itself). Spawning is one file at a time: a boot per mid-file run.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { skipsIn } = require('openvibe-shared/test-runner');

// Nothing-but-browser files, guarded at the top.
const TOP_LEVEL = [
    'chat-canvas-scroll-chrome.test.js',
    'chat-waiting-chrome.test.js',
    'compare-scroll-chrome.test.js',
    'actor-verify-pages-chrome.test.js',
    'desk-take-page-chrome.test.js',
    'hero-glow-chrome.test.js',
    'chat-fits-chrome.test.js',
    'chat-session-chrome.test.js',
    'desk-reopen-chrome.test.js',
    'actor-you-errors-chrome.test.js',
    'actor-you-computer-chrome.test.js',
    'actor-you-queue-chrome.test.js',
];
// Files whose server checks always run and whose browser part is guarded inside the file.
const MID_FILE = [
    'actor-plan-card.test.js',
    'task-run-bar.test.js',
    'chat-now-cost.test.js',
    'teach-routines-page.test.js',
];
const REQUIRED_VARS = ['OV_REQUIRE_BROWSER', 'OV_REQUIRE_ACTOR_SCROLL_BROWSER', 'OV_REQUIRE_ACTOR_VERIFY_BROWSER'];

function runWithoutBrowser(file, extra) {
    const env = { ...process.env, OV_SKIP_BROWSER: '1', NO_PROXY: process.env.NO_PROXY || '127.0.0.1,localhost', no_proxy: process.env.no_proxy || '127.0.0.1,localhost' };
    for (const name of REQUIRED_VARS) delete env[name];
    Object.assign(env, extra);
    const r = spawnSync(process.execPath, [path.join(__dirname, file)], { env, encoding: 'utf8', timeout: 180000 });
    return { code: r.status, output: `${r.stdout || ''}${r.stderr || ''}` };
}

for (const file of [...TOP_LEVEL, ...MID_FILE]) {
    const required = runWithoutBrowser(file, { OV_REQUIRE_BROWSER: '1' });
    assert.equal(required.code, 1, `${file}: a required browser run fails closed without a browser:\n${required.output}`);
    assert.match(required.output, /REQUIRED browser run unavailable/, `${file}: the failure names the required run`);
    assert.deepEqual(skipsIn(required.output), [], `${file}: the required run is a failure, not a skip`);
}

const ordinary = runWithoutBrowser('actor-plan-card.test.js', {});
assert.equal(ordinary.code, 0, `actor-plan-card.test.js: without a requirement its server checks still pass:\n${ordinary.output}`);
const reasons = skipsIn(ordinary.output);
assert.equal(reasons.length, 1, `actor-plan-card.test.js: the runner must see one recognised skip, not a pass: ${JSON.stringify(ordinary.output)}`);
assert.match(reasons[0], /OV_SKIP_BROWSER=1/, 'actor-plan-card.test.js: the skip names why');

process.stdout.write('required-browser-fails-closed: all passed\n');
