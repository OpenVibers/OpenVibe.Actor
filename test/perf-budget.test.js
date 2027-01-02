'use strict';
// Size budgets for openvibe.actor's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit about 10% above the
// 2026-10-08 measurement (see below); raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// Budgets are set from the numbers measured on 2026-10-08 (the real ones, fresh database), rounded up with about 10%
// headroom; file counts are the measured counts and external files stay at 0.
const BUDGETS = {
    htmlRawKB: 99.5, // 99.5 openvibe-shared v4.534.0 (2026-12-26: measured 99.1, raised by pin-bump from 99); 99 openvibe-shared v4.531.0 (2026-12-26: measured 98.8, raised by pin-bump from 98); 98 openvibe-shared v4.518.0 (2026-12-25: measured 97.6, raised by pin-bump from 97.5); 97.5 openvibe-shared v4.491.0 (2026-12-22: measured 97.1, raised by pin-bump from 96.5); 96.5 openvibe-shared v4.479.0 (2026-12-21: measured 96.1, raised by pin-bump from 93.5); 93.5 openvibe-shared v4.422.0 (2026-12-13: measured 93.1, raised by pin-bump from 90.5); 90.5 openvibe-shared v4.405.0 (2026-12-11: measured 90.1, raised by pin-bump from 89.5); 89.5 openvibe-shared v4.391.0 (2026-12-10: measured 89.1, raised by pin-bump from 89); 89 openvibe-shared v4.345.0 (2026-11-28: measured 88.6, raised by pin-bump from 88.5); 88.5 openvibe-shared v4.336.0 (2026-11-21: measured 88.3, raised by pin-bump from 88); 88 2026-11-21: measured 87.5 with the navbar's More holding Actor's own places (seven links, was one); 86.5 openvibe-shared v4.285.0 (2026-11-16: measured 86.1, raised by pin-bump from 86); 86 (2026-11-14: measured 85.6 with the home's One agent system section and its four glyph tiles, plan §AB.15); 82 openvibe-shared v4.250.0 (2026-11-14: measured 82, raised by pin-bump from 76); 76: measured 75.6 with the OpenVibe glyphs in the home's feature cards (2026-11-13; the shared showcase draws an `ov:` glyph as inline SVG, so the page is 0.6 KB larger and no Font Awesome path is used); 75: openvibe-shared v4.201.0 (2026-11-11: measured 74.6, raised by pin-bump from 74.5); 74.5: measured 74.3 with 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 72.9: measured 70.9 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
                       // 53.2 with the rich home (10-22): numbers, task templates, the 34 Tools chips, the API samples, the questions
    htmlBrotliKB: 18.5, // 18.5 openvibe-shared v4.499.0 (2026-12-24: measured 18.1, raised by pin-bump from 18; with the recorded Tools catalog it measures 18.0 to 18.1, and the page's commit id alone moves it by 0.1, so 18 failed main at random); 18 openvibe-shared v4.479.0 (2026-12-21: measured 17.9, raised by pin-bump from 17.5); 17.5 openvibe-shared v4.422.0 (2026-12-13: measured 17.4, raised by pin-bump from 17); 17 openvibe-shared v4.345.0 (2026-11-28: measured 16.7, raised by pin-bump from 16.6); 16.6 (2026-11-14: measured 16.2 with the home's One agent system section, plan §AB.15); 15.8: CI Node 22.22.1 measures 15.7 with Shared 4.202.0 (2026-11-11); 15.6: measured 15.1 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsFiles: 7, // 7 openvibe-shared v4.583.0 (2026-12-30: measured 7, raised by pin-bump from 6); 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 5); 5 (theme-loader, web-runtime, navbar, footer, boost: openvibe-shared/shell)
    jsRawKB: 394.5, // 394.5: measured 394.1 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 393: measured 392.5 with 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 376.7: measured 368.7 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 94, // 94: measured 93.7 with 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 89.8: measured 89.7 KB brotli with openvibe-shared 4.186.0 (the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls), 2026-11-10; 89.5: measured 87.5 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 8, // 8 openvibe-shared v4.576.0 (2026-12-29: measured 8, raised by pin-bump from 6); 6 openvibe-shared v4.547.0 (2026-12-27: measured 6, raised by pin-bump from 5); 5 with the shared kit.css and room.css (2026-10-29: the home as a taste and a door, 17 → 5.1 phone screens); 2 (actor.css + the cached /shared/showcase.css); 3 with home.css, the home's own sections (10-22)
    cssRawKB: 215.5, // 215.5 openvibe-shared v4.614.0 (2027-01-02: measured 215.2, raised by pin-bump from 215); 215 openvibe-shared v4.600.0 (2027-01-01: measured 214.8, raised by pin-bump from 214); 214 openvibe-shared v4.581.0 (2026-12-30: measured 213.6, raised by pin-bump from 213.5); 213.5 openvibe-shared v4.576.0 (2026-12-29: measured 213.4, raised by pin-bump from 204.5); 204.5 openvibe-shared v4.567.0 (2026-12-29: measured 204.2, raised by pin-bump from 204); 204 Actor #1074 (2026-12-28: measured 203.6, the home hero glow fades before the page edges); 203.5 openvibe-shared v4.559.0 (2026-12-28: measured 203.1, raised by pin-bump from 201.5); 201.5 openvibe-shared v4.554.0 (2026-12-27: measured 201.1, raised by pin-bump from 201); 201 openvibe-shared v4.549.0 (2026-12-27: measured 200.8, raised by pin-bump from 200); 200 openvibe-shared v4.547.0 (2026-12-27: measured 199.8, raised by pin-bump from 173.5); 173.5 openvibe-shared v4.518.0 (2026-12-25: measured 173.2, raised by pin-bump from 173); 173 openvibe-shared v4.515.0 (2026-12-24: measured 172.8, raised by pin-bump from 172); 172 openvibe-shared v4.476.0 (2026-12-20: measured 171.9, raised by pin-bump from 169.5); 169.5 openvibe-shared v4.459.0 (2026-12-17: measured 169.1, raised by pin-bump from 169); 169 (2026-12-16: measured 168.7, softer status pills, from 168.5); 168.5 openvibe-shared v4.444.0 (2026-12-16: measured 168.4, raised by pin-bump from 168); 168 openvibe-shared v4.434.0 (2026-12-14: measured 167.6, raised by pin-bump from 162.7); 162.7 (2026-12-13: measured 162.7, words in a status colour read the theme ink); 162.6 Actor #774 (2026-12-13: measured 162.6, 44 px touch chips); 162.5 openvibe-shared v4.388.0 (2026-12-10: measured 162.2, raised by pin-bump from 162); 162 openvibe-shared v4.386.0 (2026-12-09: measured 161.9, raised by pin-bump from 161.5); 161.5 openvibe-shared v4.378.0 (2026-12-09: measured 161.1, raised by pin-bump from 161); 161 2026-12-07: measured 160.6 with Remove and its Undo on Your tasks; 160 openvibe-shared v4.366.1 (2026-12-06: measured 159.8, raised by pin-bump from 158); 158 2026-11-29: measured 157.5 with an off way's row at full contrast (dashed edge, grey tile); 157.5 openvibe-shared v4.350.0 (2026-11-29: measured 157.1, raised by pin-bump from 157); 157 2026-11-28: tables above a phone keep their words whole (+0.1 KB); 156.5 openvibe-shared v4.345.0 (2026-11-28: measured 156.2, raised by pin-bump from 156); 156 2026-11-21: measured 155.4 with Who does the work redesigned (ways as rows, the models from Exchange, modes, the check); 149 2026-11-19: measured 148.8 with Your tasks redesigned (filter chips, task rows, the mode as pills); 144 2026-11-18: measured 143.5 with Actor #600's no-sideways-pan rules (.page); 143 openvibe-shared v4.291.0 (2026-11-17: measured 143, raised by pin-bump from 136); 136 openvibe-shared v4.285.0 (2026-11-16: measured 135.7, raised by pin-bump from 134.5); 134.5 openvibe-shared v4.284.0 (2026-11-16: measured 134.3, raised by pin-bump from 132); 132 openvibe-shared v4.276.0 (2026-11-15: measured 131.6, raised by pin-bump from 131.5); 131.5 openvibe-shared v4.256.0 (2026-11-14: measured 131.3, raised by pin-bump from 130); 130 openvibe-shared v4.250.0 (2026-11-14: measured 130, raised by pin-bump from 128.7); 128.7: measured 123.7 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 40.5, // 40.5 openvibe-shared v4.600.0 (2027-01-01: measured 40.2, raised by pin-bump from 40); 40 openvibe-shared v4.576.0 (2026-12-29: measured 40, raised by pin-bump from 38); 38 openvibe-shared v4.561.0 (2026-12-28: measured 37.6, raised by pin-bump from 37.5); 37.5 openvibe-shared v4.549.0 (2026-12-27: measured 37.1, raised by pin-bump from 37); 37 openvibe-shared v4.547.0 (2026-12-27: measured 36.9, raised by pin-bump from 32); 32 openvibe-shared v4.476.0 (2026-12-20: measured 31.9, raised by pin-bump from 31.7); 31.7 2026-12-16: measured 31.6 with the full-width Actor example at tablet widths (#1133); 31.5 openvibe-shared v4.434.0 (2026-12-14: measured 31.3, raised by pin-bump from 31); 31 openvibe-shared v4.388.0 (2026-12-10: measured 30.6, raised by pin-bump from 30.5); 30.5 openvibe-shared v4.366.1 (2026-12-06: measured 30.2, raised by pin-bump from 30.1); 30.1 2026-11-29: measured 29.9 with an off way's row at full contrast (the release check's axe); 29.8 2026-11-28: measured 29.7 with the tables rule; 29.6 2026-11-21: measured 29.4 with Who does the work redesigned; 28.6 2026-11-19: measured 28.5 with Your tasks redesigned; 28.3: measured 27.1 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    externalFiles: 0,   // 0
};

// The home lists the tools OpenVibe.Tools can run, read from its catalog at serve time. Read from the live site, the
// page's size followed production's catalog and whether it answered within the home's one second (17.5 KB brotli
// without it, 18.0 with it, 18.1 on CI on 2026-12-24), so the budget failed main with no change here. The catalog is
// a recorded copy instead: the 34 tools Actor could call on 2026-12-24, with the fields the filter and the page read.
const CATALOG = fs.readFileSync(path.join(__dirname, 'fixtures', 'tools', 'openvibe-tools-catalog.json'));
const CATALOG_TOOLS = JSON.parse(CATALOG).tools.length;

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    let catalogReads = 0;
    const tools = http.createServer((req, res) => {
        if (req.method !== 'GET' || req.url !== '/api/v1/tools') { res.writeHead(404); return res.end(); }
        catalogReads += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(CATALOG);
    });
    await new Promise((resolve) => tools.listen(0, '127.0.0.1', resolve));
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', ACTOR_PGLITE_DIR: pgliteDir,
            // The page names its own origin (canonical, og:url, JSON-LD); with the test's random port that alone moved
            // the brotli size by up to 70 bytes. Measured as production names itself, the page is the same every run.
            BASE_URL: 'https://openvibe.actor',
            ACTOR_TOOLS_URL: `http://127.0.0.1:${tools.address().port}`,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (ACTOR_PGLITE_DIR)');
        const home = await fetch(`${base}/`).then((r) => r.text());
        assert.ok(catalogReads > 0, 'the home did not read the recorded Tools catalog (ACTOR_TOOLS_URL)');
        assert.ok(home.includes(`${CATALOG_TOOLS} from OpenVibe.Tools`), `the home does not list the ${CATALOG_TOOLS} recorded tools`);
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        tools.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
