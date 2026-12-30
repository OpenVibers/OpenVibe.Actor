'use strict';
// The browser tests on test/helpers/chrome.js without a browser. The runner (openvibe-shared/test-runner) may list such
// a file only as SKIPPED (○), never as a pass, so its skip line must be the runner's recognised `<label>: skipped
// (<why>)`. Where the run is required (OV_REQUIRE_BROWSER=1: the CI lanes and the onboarding-browser job) the same
// missing browser must fail the run. OV_SKIP_BROWSER=1 stands in for a missing Chrome, so this runs on any machine.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { skipsIn } = require('openvibe-shared/test-runner');

function runWithoutBrowser(file, extra) {
    const env = { ...process.env, OV_SKIP_BROWSER: '1', ...extra };
    if (!extra.OV_REQUIRE_BROWSER) delete env.OV_REQUIRE_BROWSER;
    const r = spawnSync(process.execPath, [path.join(__dirname, file)], { env, encoding: 'utf8', timeout: 30000 });
    return { code: r.status, output: `${r.stdout || ''}${r.stderr || ''}` };
}

for (const file of ['onboarding-first-ask-chrome.test.js', 'actor-page-chrome.test.js', 'share-gate-chrome.test.js']) {
    const ordinary = runWithoutBrowser(file, {});
    assert.equal(ordinary.code, 0, `${file}: ${ordinary.output}`);
    const reasons = skipsIn(ordinary.output);
    assert.equal(reasons.length, 1, `${file}: the runner must see one skip, not a pass: ${JSON.stringify(ordinary.output)}`);
    assert.match(reasons[0], /OV_SKIP_BROWSER=1/, `${file}: the skip names why`);
    assert.doesNotMatch(ordinary.output, /passed/, `${file}: a skipped browser run never reports a pass`);

    const required = runWithoutBrowser(file, { OV_REQUIRE_BROWSER: '1' });
    assert.equal(required.code, 1, `${file}: a required browser run fails closed without a browser: ${required.output}`);
    assert.deepEqual(skipsIn(required.output), [], `${file}: the required run is a failure, not a skip`);
    assert.match(required.output, /REQUIRED browser run unavailable/);
}

process.stdout.write('onboarding-first-ask-skip: all passed\n');
