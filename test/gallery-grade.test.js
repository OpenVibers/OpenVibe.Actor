'use strict';
/**
 * Each gallery card carries the measured grade of the version it names (plan 254; ACTOR_EXPERT_GRADES=1): the /experts
 * cards and GET /api/v1/gallery (the list Design's gallery reads). Off by default: no grade and nothing read. A newer
 * version without a check shows no grade, never the older one's. A grade read that fails says 'unread', the list keeps
 * serving, and that list is kept 15 s, not a minute, by Actor and (Cache-Control) by any cache after it. A version's
 * check is written all at once or not at all.
 *   node test/gallery-grade.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const checks = require('../server/agents/expert-checks');

const COACH = 'bp_budget_coach';
const DEBT = 'bp_debt_planner';
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

(async () => {
    const t = await boot();
    const s = t.ctx.s;
    const grade = (id, version, example, score) => s.db.query(`INSERT INTO expert_checks (blueprint_id, version, example, ask, good, answer, score, level, model, cost_usd)
        VALUES ($1, $2, $3, 'ask', 'good', 'An answer.', $4, 'Good', 'test', 0)`, [id, version, example, score]);
    const cardOf = (text, id) => (new RegExp(`<a class="ex-card" href="/experts/${id}">[\\s\\S]*?</a>`).exec(text) || [''])[0];
    const apiCard = async (id) => {
        const r = await t.get('/api/v1/gallery');
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        const body = r.json();
        return { body, card: body.experts.find((c) => c.id === id) };
    };
    // Every read of expert_checks, and a switch to make those reads fail.
    const many = s.db.many.bind(s.db);
    let gradeReads = 0;
    let gradeFails = false;
    s.db.many = async (sql, params) => {
        if (/FROM expert_checks/.test(sql)) {
            gradeReads += 1;
            if (gradeFails) throw new Error('database gone');
        }
        return many(sql, params);
    };
    try {
        // The coach's version 1 is graded 4 and 3 (a mean of 3.5); the debt planner's version 1 is graded 5.
        await grade(COACH, 1, 0, 4);
        await grade(COACH, 1, 1, 3);
        await grade(DEBT, 1, 0, 5);

        await check('off by default: no card has a grade, and no grade is read', async () => {
            assert.strictEqual(t.ctx.config.expert.grades, false);
            const before = gradeReads;
            const { body, card } = await apiCard(COACH);
            assert.strictEqual(body.grades, 'off');
            assert.ok(body.experts.every((c) => c.grade === null), 'every card says null');
            assert.strictEqual(card.version, 1);
            const page = await t.get('/experts');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('ex-card-grade'), 'no grade on a card');
            const one = (await t.get(`/api/v1/gallery/${COACH}`)).json();
            assert.deepStrictEqual([one.grade, one.grades], [null, 'off']);
            assert.strictEqual(gradeReads, before, 'nothing asked of expert_checks');
        });

        t.ctx.config.expert.grades = true;

        await check('on: each card shows the grade of the version it names', async () => {
            const page = await t.get('/experts');
            assert.match(cardOf(page.text, COACH), /<span class="ex-card-grade">Checked on its examples: 3\.5 of 5<\/span>/);
            assert.match(cardOf(page.text, DEBT), /Checked on its examples: 5\.0 of 5/);
            assert.ok(!cardOf(page.text, 'bp_security_reviewer').includes('ex-card-grade'), 'a version with no check has no grade');
            const one = (await t.get(`/api/v1/gallery/${COACH}`)).json();
            assert.strictEqual(one.grades, 'ok');
            assert.deepStrictEqual({ ...one.grade, at: undefined }, { version: 1, mean: 3.5, of: 5, count: 2, at: undefined });
        });

        // Version 2 of the coach is published: it has no check yet.
        const v1 = (await blueprints.get(s, 'service:actor', COACH)).doc;
        await blueprints.saveDraft(s, 'service:actor', COACH, { ...v1, summary: `${v1.summary} Now with more.` });
        assert.strictEqual((await blueprints.publish(s, 'service:actor', COACH)).doc.version, 2);

        await check('a newer version without a check shows no grade, never the older one\'s', async () => {
            const page = await t.get('/experts');
            assert.match(cardOf(page.text, COACH), /Now with more\./, 'the card shows version 2');
            assert.ok(!cardOf(page.text, COACH).includes('ex-card-grade'), 'version 1\'s 3.5 is not version 2\'s');
            const newest = (await t.get(`/api/v1/gallery/${COACH}`)).json();
            assert.deepStrictEqual([newest.version, newest.grade], [2, null]);
            const old = (await t.get(`/api/v1/gallery/${COACH}?version=1`)).json();
            assert.deepStrictEqual([old.blueprint.version, old.grade && old.grade.version, old.grade && old.grade.mean], [1, 1, 3.5], '?version=1 carries version 1\'s own grade');
        });

        await check('the list kept from while it was off is read again after its minute, with grades', async () => {
            shift += 61_000;
            const { body, card } = await apiCard(COACH);
            assert.strictEqual(body.grades, 'ok');
            assert.deepStrictEqual([card.version, card.grade], [2, null]);
            const debt = body.experts.find((c) => c.id === DEBT);
            assert.deepStrictEqual([debt.grade.version, debt.grade.mean, debt.grade.count], [1, 5, 1]);
        });

        await check('a grade read that fails says "unread", the list still serves, and is kept 15 s', async () => {
            shift += 61_000;
            gradeFails = true;
            const { body } = await apiCard(COACH);
            assert.strictEqual(body.grades, 'unread', 'a failed read is not "no grades"');
            assert.ok(body.experts.length > 5 && body.experts.every((c) => c.grade === null));
            const one = await t.get(`/api/v1/gallery/${DEBT}`);
            assert.strictEqual(one.status, 200);
            assert.deepStrictEqual([one.json().grade, one.json().grades], [null, 'unread']);
            const page = await t.get('/experts');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('ex-card-grade') && page.text.includes('ex-card'), 'the cards, without grades');
            gradeFails = false;
            shift += 10_000;
            assert.strictEqual((await apiCard(COACH)).body.grades, 'unread', 'within 15 s the kept list is served');
            shift += 6_000;
            const again = await apiCard(DEBT);
            assert.strictEqual(again.body.grades, 'ok');
            assert.strictEqual(again.card.grade.mean, 5, 'read again after 15 s, not a minute');
        });

        await check('unread-cache-header: an answer whose grades could not be read is cached 15 s at most, never a minute', async () => {
            const maxAge = (r) => {
                const cc = String(r.headers.get('cache-control') || '');
                const m = /max-age=(\d+)/.exec(cc);
                assert.ok(m, `a max-age in "${cc}"`);
                return Number(m[1]);
            };
            shift += 61_000;
            gradeFails = true;
            // Each card's price is worked out on its read (plan 254): a price reader that takes time must not shorten the
            // fresh list's 15 s, which is measured when the list is read, not after its prices are awaited.
            const prices = t.ctx.expertPrices;
            t.ctx.expertPrices = { perRun: async () => { shift += 5; return null; } };
            try {
                const list = await t.get('/api/v1/gallery');
                assert.strictEqual(list.json().grades, 'unread');
                assert.strictEqual(list.headers.get('cache-control'), 'public, max-age=15', 'the fresh unread list: 15 s');
                shift += 10_000;
                const kept = await t.get('/api/v1/gallery');
                assert.strictEqual(kept.json().grades, 'unread', 'the kept copy');
                assert.ok(maxAge(kept) <= 5, `the kept copy is cached only what is left of its 15 s, not ${maxAge(kept)} s`);
                const one = await t.get(`/api/v1/gallery/${DEBT}`);
                assert.strictEqual(one.json().grades, 'unread');
                assert.strictEqual(one.headers.get('cache-control'), 'public, max-age=15', 'one Expert, unread: 15 s');
                const page = await t.get('/experts');
                assert.strictEqual(page.status, 200);
                assert.ok(maxAge(page) <= 15, `the /experts page, unread, is cached ${maxAge(page)} s`);
            } finally {
                gradeFails = false;
                t.ctx.expertPrices = prices;
            }
            shift += 6_000;
            const back = await t.get('/api/v1/gallery');
            assert.strictEqual(back.json().grades, 'ok');
            assert.strictEqual(back.headers.get('cache-control'), 'public, max-age=60', 'read grades keep their minute');
            const oneBack = await t.get(`/api/v1/gallery/${DEBT}`);
            assert.strictEqual(oneBack.headers.get('cache-control'), 'public, max-age=60');
            assert.strictEqual(maxAge(await t.get('/experts')), 60);
        });

        await check('a check for version 2 shows on its card once written', async () => {
            await grade(COACH, 2, 0, 2);
            const page = await t.get('/experts');
            assert.match(cardOf(page.text, COACH), /Checked on its examples: 2\.0 of 5/);
            shift += 61_000;
            const { card } = await apiCard(COACH);
            assert.deepStrictEqual([card.version, card.grade.version, card.grade.mean], [2, 2, 2]);
        });

        await check('a version\'s check is written all at once: a failed write leaves no half of it', async () => {
            const query = s.db.query.bind(s.db);
            let inserts = 0;
            s.db.query = async (sql, params) => {
                if (/INSERT INTO expert_checks/.test(sql) && params[0] === 'bp_compute_buyer' && ++inserts === 2) throw new Error('disk full');
                return query(sql, params);
            };
            const models = {
                decideReady: () => true,
                chat: async () => ({ text: 'An answer.', cost_usd: 0, model: 'test' }),
                decide: async () => ({ answers: { grade: { type: 'score', score: 3 } } }),
            };
            try {
                const doc = (await blueprints.get(s, 'service:actor', 'bp_compute_buyer')).doc;
                assert.ok(doc.knows.examples.length >= 2, 'the Expert has two examples or more');
                await assert.rejects(checks.run(s, { models, limit: 20, log: { info() {}, warn() {} } }), /disk full/);
                assert.strictEqual(inserts, 2);
                const rows = await many('SELECT example FROM expert_checks WHERE blueprint_id = $1', ['bp_compute_buyer']);
                assert.deepStrictEqual(rows, [], 'the first example\'s row is not left alone');
            } finally {
                s.db.query = query;
            }
        });
    } finally {
        s.db.many = many;
        Date.now = realNow;
        await t.close();
        done();
    }
})().catch((err) => { console.error(err); process.exit(1); });
