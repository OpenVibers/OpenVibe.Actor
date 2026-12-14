'use strict';
/**
 * Not found (12-09, the error-page walk, UI note #357): a task that is not there, or not the viewer's, answered a bare
 * heading and a line, and a signed-in person got no way on at all; an unknown address a bare heading with inline links.
 * Each is the network's not-found card (openvibe-shared kit.gone, kit.css loaded) with the ways on, still 404, and a
 * stranger's task answers exactly like no task.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const NONE = '/tasks/00000000-0000-4000-8000-000000000000';
const card = (text) => assert.match(text, /<section class="ovk-gone"/, 'the not-found card');
const styled = (text) => assert.match(text, /kit[^"]*\.css/, 'the card is styled');

(async () => {
    const t = await boot();
    try {
        const ada = t.network.addUser('ada');
        await check('a signed-out visitor to a task gets the card, a sign-in that comes back to it, and Actor home', async () => {
            const res = await t.get(NONE, { headers: { accept: 'text/html' } });
            assert.strictEqual(res.status, 404);
            card(res.text); styled(res.text);
            assert.match(res.text, /class="ovk-gone-title">Task not found</);
            assert.match(res.text, /Sign in to see your task/);
            assert.match(res.text, /href="\/auth\/login\?next=%2Ftasks%2F00000000-0000-4000-8000-000000000000"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>Sign in</);
            assert.match(res.text, /href="\/"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>Actor home</);
        });
        await check('a signed-in person gets the card with Your tasks and Give Actor a task, never a dead end', async () => {
            const res = await t.get(NONE, { as: ada, headers: { accept: 'text/html' } });
            assert.strictEqual(res.status, 404);
            card(res.text); styled(res.text);
            assert.match(res.text, /There is no task here that belongs to you/);
            assert.match(res.text, /href="\/tasks"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>Your tasks</);
            assert.match(res.text, /href="\/"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>Give Actor a task</);
        });
        await check('an unknown address gets the card with the ways on', async () => {
            const res = await t.get('/this-page-does-not-exist-1209', { headers: { accept: 'text/html' } });
            assert.strictEqual(res.status, 404);
            card(res.text); styled(res.text);
            assert.match(res.text, /class="ovk-gone-title">Page not found</);
            assert.match(res.text, /href="\/agents"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>The agents</);
            assert.match(res.text, /<title>Page not found/);
        });
    } finally { await t.close(); }
    done();
})();
