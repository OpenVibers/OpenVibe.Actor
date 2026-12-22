'use strict';
/** test/helpers/finish.js: a rejected teardown must fail the file (exit 1, no "all passed"), a clean one
 *  passes, and a setup failure exits 1 even when teardown succeeds. Each case runs in a child process,
 *  because finish() ends the process it runs in. */
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { check, done } = require('./helpers/boot');

const FINISH = path.join(__dirname, 'helpers', 'finish.js');
function runChild(body) {
    const src = `const { finish } = require(${JSON.stringify(FINISH)}); (async () => { ${body} })();`;
    return spawnSync(process.execPath, ['-e', src], { encoding: 'utf8', timeout: 30000 });
}

(async () => {
    await check('a rejected teardown fails the file: exit 1, no success line', async () => {
        const r = runChild("await finish({ close: async () => { throw new Error('close failed'); } }, null);");
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.ok(!r.stdout.includes('all passed'), 'no success line after a failed teardown');
        assert.ok(r.stdout.includes('✗ teardown'), 'the teardown failure is named');
        assert.ok(r.stdout.includes('close failed'), 'with its cause');
    });
    await check('a clean teardown passes', async () => {
        const r = runChild('await finish({ close: async () => {} }, null);');
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.ok(r.stdout.includes('all passed'));
    });
    await check('a setup failure exits 1 after closing, even when teardown succeeds', async () => {
        const r = runChild("let closed = false; process.on('exit', () => { if (!closed) process.stdout.write('NOT CLOSED'); }); await finish({ close: async () => { closed = true; } }, new Error('setup broke'));");
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.ok(!r.stdout.includes('all passed'));
        assert.ok(!r.stdout.includes('NOT CLOSED'), 'teardown ran before the exit');
        assert.ok(r.stderr.includes('setup broke'));
    });
    await check('no boot at all (boot itself threw): a setup failure still exits 1', async () => {
        const r = runChild("await finish(null, new Error('boot broke'));");
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.ok(r.stderr.includes('boot broke'));
    });
    done();
})().catch((err) => { console.error(err); process.exit(1); });
