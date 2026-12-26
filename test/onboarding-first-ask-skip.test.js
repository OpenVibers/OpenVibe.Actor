'use strict';
// test/onboarding-first-ask-chrome.test.js without a browser, as the ordinary npm test / test:pg lanes run it (Actor's
// package has no Playwright). The runner (openvibe-shared/test-runner) may list it only as SKIPPED (○), never as a
// pass, so its skip line must be the runner's recognised `<label>: skipped (<why>)`. In the dedicated
// onboarding-browser job (ACTOR_BROWSER_REQUIRED=1) the same missing browser must fail the run.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { skipsIn } = require('openvibe-shared/test-runner');

const file = path.join(__dirname, 'onboarding-first-ask-chrome.test.js');
function runWithoutBrowser(extra) {
    const env = { ...process.env, OV_SKIP_BROWSER: '1', ...extra };
    if (!extra.ACTOR_BROWSER_REQUIRED) delete env.ACTOR_BROWSER_REQUIRED;
    const r = spawnSync(process.execPath, [file], { env, encoding: 'utf8', timeout: 30000 });
    return { code: r.status, output: `${r.stdout || ''}${r.stderr || ''}` };
}

const ordinary = runWithoutBrowser({});
assert.equal(ordinary.code, 0, ordinary.output);
const reasons = skipsIn(ordinary.output);
assert.equal(reasons.length, 1, `the runner must see one skip, not a pass: ${JSON.stringify(ordinary.output)}`);
assert.match(reasons[0], /OV_SKIP_BROWSER=1/, 'the skip names why');
assert.doesNotMatch(ordinary.output, /all passed/, 'a skipped browser run never reports a pass');

const required = runWithoutBrowser({ ACTOR_BROWSER_REQUIRED: '1' });
assert.equal(required.code, 1, `the dedicated Chromium job fails closed without a browser: ${required.output}`);
assert.deepEqual(skipsIn(required.output), [], 'the required run is a failure, not a skip');
assert.match(required.output, /REQUIRED browser run unavailable/);

process.stdout.write('onboarding-first-ask-skip: all passed\n');
