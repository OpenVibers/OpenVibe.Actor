'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'compare.js'), 'utf8');
const steps = { href: '/chat/run-one', text: 'Its steps' };
const report = { href: '/guide/report', text: 'Read the report' };
const detail = { href: '/guide/report', text: 'Read the detail' };

// Drive the real polling script with benign rendered-card state, including its Shared decoration.
async function poll({ active, links = [report], nextLinks = links, nextFooter = [steps], shared = true }) {
    const attrs = (initial = {}) => ({
        getAttribute: (name) => initial[name] ?? null,
        hasAttribute: (name) => Object.hasOwn(initial, name),
        setAttribute(name, value) { initial[name] = String(value); },
    });
    const body = {};
    const state = { activeElement: body };
    const focus = (el) => {
        el.focus = (options) => { el.focusOptions = { ...options }; state.activeElement = el; };
        return el;
    };
    const lede = attrs({ 'data-cmp-state': 'running' });
    const updatedLede = attrs({ 'data-cmp-state': 'done' });
    const makeCard = (rev, inside, outside) => {
        const makeLink = ({ href, text }) => focus({ ...attrs({ href }), textContent: text, matches: (s) => s === 'a[href]' });
        const answer = focus({ ...attrs(), scrollTop: 0, clientHeight: 200, scrollHeight: 800, links: inside.map(makeLink) });
        answer.contains = (el) => el === answer || answer.links.includes(el);
        answer.querySelectorAll = (s) => { assert.equal(s, 'a[href]'); return answer.links; };
        const footer = outside.map(makeLink);
        const card = focus({
            ...attrs({ 'data-cmp-rev': rev }),
            answer, footer, inside, outside,
            contains: (el) => el === card || answer.contains(el) || footer.includes(el),
            querySelector: (s) => (assert.equal(s, '.cmp-answer'), answer),
            querySelectorAll: (s) => (assert.equal(s, 'a[href]'), [...answer.links, ...footer]),
            replaceWith(fresh) {
                assert.equal(cards[0], card);
                if (card.contains(state.activeElement)) state.activeElement = body;
                cards[0] = fresh;
            },
        });
        return card;
    };
    const old = makeCard('old', links, [steps]);
    const sibling = makeCard('steady', [], []);
    const cards = [old, sibling];
    const next = [makeCard('next', nextLinks, nextFooter), makeCard('steady', [], [])];
    const sides = { querySelectorAll: (key) => (assert.equal(key, ':scope > *'), cards.slice()) };
    const nextSides = { querySelectorAll: (key) => (assert.equal(key, ':scope > *'), next.slice()) };
    const read = (s, l, key) => ({ '.cmp-sides': s, '[data-cmp-state]': l })[key] || null;
    const document = Object.assign(state, {
        querySelector: (key) => read(sides, lede, key),
        importNode: (card) => makeCard(card.getAttribute('data-cmp-rev'), card.inside, card.outside),
    });
    const timers = [];
    const rails = [];
    const window = shared ? {
        OpenVibeScroll: { scan(card) { rails.push(card); } },
        OpenVibeNavbar: { focusScrollers() {
            if (!cards[0].answer.links.length) cards[0].answer.setAttribute('tabindex', '0');
        } },
    } : {};
    old.answer.scrollTop = 221;
    if (active === 'answer') old.answer.setAttribute('tabindex', '0');
    const original = active === 'outside' ? sibling.answer : active === 'answer' ? old.answer
        : active === 'footer' ? old.footer[0] : old.answer.links[active];
    assert.ok(original);
    original.focus({ preventScroll: true });
    vm.runInNewContext(script, {
        document, window, location: { href: 'https://fixture.invalid/compare/synthetic' },
        DOMParser: class { parseFromString() { return { querySelector: (key) => read(nextSides, updatedLede, key) }; } },
        fetch: async () => ({ ok: true, text: async () => '<html>inert comparison fixture</html>' }),
        setTimeout: (fn) => timers.push(fn),
    });
    assert.equal(timers.length, 1);
    timers.shift()();
    await new Promise(setImmediate);
    assert.equal(lede.getAttribute('data-cmp-state'), 'done', 'poll settled');
    assert.equal(cards[0].getAttribute('data-cmp-rev'), 'next');
    assert.notEqual(cards[0], old);
    assert.equal(cards[1], sibling, 'an unchanged sibling is never rebuilt');
    assert.equal(cards[0].answer.scrollTop, 221, 'restore the changed answer’s own scroll');
    assert.deepEqual(rails, shared ? [cards[0]] : []);
    return { active: state.activeElement, card: cards[0], original };
}

test('a status-only update refocuses the same answer citation', async () => {
    const { active, card } = await poll({ active: 0 });
    assert.equal(active, card.answer.links[0]);
    assert.deepEqual(active.focusOptions, { preventScroll: true });
});

test('a status-only update refocuses the same steps link', async () => {
    const { active, card } = await poll({ active: 'footer' });
    assert.equal(active, card.footer[0]);
});

test('a surviving citation keeps focus after the answer adds a different link', async () => {
    const { active, card } = await poll({ active: 0, nextLinks: [detail, report] });
    assert.equal(active, card.answer.links[1]);
});

test('two identical citations retain the same occurrence when the answer changes', async () => {
    const { active, card } = await poll({ active: 1, links: [report, report], nextLinks: [report, detail, report] });
    assert.equal(active, card.answer.links[2]);
});

test('a removed citation falls back to the scroller, not another link with the same URL', async () => {
    const { active, card } = await poll({ active: 0, nextLinks: [detail] });
    assert.equal(active, card.answer);
    assert.equal(card.answer.getAttribute('tabindex'), '-1');
});

test('a removed footer link falls back to the changed card', async () => {
    const { active, card } = await poll({ active: 'footer', nextFooter: [] });
    assert.equal(active, card);
    assert.equal(card.getAttribute('tabindex'), '-1');
});

test('a changed active scroller keeps focus without waiting for the optional Shared loader', async () => {
    const { active, card } = await poll({ active: 'answer', links: [], shared: false });
    assert.equal(active, card.answer);
    assert.equal(card.answer.getAttribute('tabindex'), '-1');
});

test('a focused scroller whose answer gains a link keeps focus on the scroller', async () => {
    // Shared stops marking a box that holds a link, so the new answer has no tab stop of its own.
    const { active, card } = await poll({ active: 'answer', links: [], nextLinks: [report] });
    assert.equal(active, card.answer);
    assert.equal(card.answer.getAttribute('tabindex'), '-1');
    assert.deepEqual(active.focusOptions, { preventScroll: true });
});

test('a changed active scroller keeps its normal tab stop when Shared marks it', async () => {
    const { active, card } = await poll({ active: 'answer', links: [] });
    assert.equal(active, card.answer);
    assert.equal(card.answer.getAttribute('tabindex'), '0');
});

test('a rerender of the other card does not steal focus', async () => {
    const { active, original } = await poll({ active: 'outside' });
    assert.equal(active, original);
});
