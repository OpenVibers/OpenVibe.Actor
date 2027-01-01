'use strict';
const kit = require('openvibe-shared/kit');
const thread = require('openvibe-shared/thread');
const taskEvents = require('../../public/js/task-events');
const { send, raw } = require('../render/layout');
const { journalThumbnailPath } = require('../runtime/artifacts');
const { AUDIENCE_TEXT } = require('../sharing');
const e = kit.esc;
const money = n => '$' + Number(n || 0).toFixed(2);
// A limit as it was saved: a cap of $0.016 reads $0.016, not $0.02 (spending stays in cents).
const capMoney = n => { const v = Number(n || 0), cents = v.toFixed(2); return '$' + (Number(cents) === v ? cents : String(v)); };
const labels = { find_work: 'Find work', earn_gig: 'Earn from a gig', grow_channel: 'Grow a channel', brief_me: 'Brief me', watch_deals: 'Watch for deals', build_it: 'Build something', inbox_zero: 'Clear my inbox', custom: 'Something else' };
const button = (text, attrs = '', primary = false) => '<button type="button" class="ovk-btn ' + (primary ? 'ovk-btn--primary' : 'ovk-btn--quiet') + '" ' + attrs + '>' + e(text) + '</button>';
const time = v => v ? '<time datetime="' + e(v) + '">' + e(new Date(v).toISOString().slice(11, 16)) + '</time>' : '';
const card = (id, title, body, attrs = '') => '<section id="' + id + '" class="ay-card ovk-answer"' + attrs + '><header class="ay-section-head"><h2>' + title + '</h2></header>' + body + '</section>';
// The plan of the task in hand (page-data.js activePlan): each step a word for where it is, the one in hand first to the eye,
// at most PLAN_SHOWN steps (the task's own page has the rest). A checklist down the card, not a wizard bar: goals are sentences.
// Each step shows its own number in the plan, so a window into a long plan (7 to 14 of 14) never reads as steps 1 to 8.
const PLAN_SHOWN = 8, PLAN_WORD = { done: 'Done', active: 'Now', todo: 'Next' };
function planCard(plan) {
    if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return '';
    const steps = plan.steps, done = steps.filter(st => st.state === 'done').length;
    const now = steps.findIndex(st => st.state === 'active'), at = now >= 0 ? now : Math.min(done, steps.length - 1);
    const from = Math.max(0, Math.min(at - 2, steps.length - PLAN_SHOWN)), shown = steps.slice(from, from + PLAN_SHOWN);
    const more = steps.length - shown.length;
    const assuming = taskEvents.assumingLine(plan.assumptions);
    return '<section class="ay-plan" aria-labelledby="ay-plan-h"><header class="ay-plan-head"><h3 id="ay-plan-h">The plan</h3><span class="ay-plan-count">' + done + ' of ' + steps.length + ' done</span></header>'
        + '<ol class="ay-plan-steps" start="' + (from + 1) + '">' + shown.map((st, i) => { const k = PLAN_WORD[st.state] ? st.state : 'todo'; return '<li class="ay-plan-step is-' + k + '"' + (k === 'active' ? ' aria-current="step"' : '') + '><span class="ay-plan-num">' + (from + i + 1) + '.</span><span class="ay-plan-mark" aria-hidden="true">' + (k === 'done' ? kit.icon('check') : '') + '</span><span class="ay-plan-goal">' + e(st.goal) + '</span><span class="ay-plan-word">' + PLAN_WORD[k] + '</span></li>'; }).join('') + '</ol>'
        + (assuming ? '<p class="ay-plan-assume">' + e(assuming) + '</p>' : '')
        + '<a class="ay-plan-link" href="/tasks/' + e(plan.task_id) + '">' + (more ? 'All ' + steps.length + ' steps' : 'Open the task') + ' ' + kit.icon('open') + '</a></section>';
}
const input = (name, label, attrs = '') => '<label>' + e(label) + '<input name="' + name + '" ' + attrs + '></label>';
function render(data, viewer = {}) {
    const { actor: a, goals = [], journal = [], messages = [], queue = [], queue_total: queueTotal = queue.length, earnings = [], weekly = [], models = [], session_id: session, model_switch_enabled: modelSwitch = false, active_run: activeRun = null, plan = null } = data;
    const asks = a.asks || [], now = a.now || {}, stop = now.limit_stop || null, caps = now.caps_today || a.caps;
    const state = asks.length || stop ? 'Waiting for you' : !a.enabled ? 'Paused' : a.status === 'working' ? 'Working' : 'Resting';
    const today = data.today || new Date().toISOString().slice(0, 10);
    const pc = a.computer.kind === 'openvibe' ? 'OpenVibe computer' : a.computer.kind === 'link' ? 'On your Link computer' : 'No computer';
    // Friendly labels for the saved Brain: the person's own key names and either Link label stay human, never
    // "Your google" / "Your node" (the provider id only crosses the wire for dispatch).
    const BRAIN_LABELS = {
        auto: 'Auto', openvibe: 'OpenVibe', 'own:openai': 'Your OpenAI key', 'own:anthropic': 'Your Anthropic key',
        'own:deepseek': 'Your DeepSeek key', 'own:google': 'Your Google key', 'own:openrouter': 'Your OpenRouter key',
        'own:mistral': 'Your Mistral key', 'own:link': 'Your Link computer', 'own:node': 'Your Link computer',
    };
    const model = BRAIN_LABELS[a.brain] || models.find(m => m.id === a.brain)?.name || a.brain.replace('own:', 'Your ');
    const pulse = '<span class="ay-pulse" aria-hidden="true"></span>';
    const avatarUrl = data.avatar_url || viewer.avatar;
    const avatar = avatarUrl && /^https:\/\//.test(avatarUrl) ? '<img src="' + e(avatarUrl) + '" alt="">' : e(a.name.slice(0, 1));
    // The status bar: it stays on screen. Who, the state as a word with a live signal, today's spend against the cap,
    // Pause or Resume as one button, and More (the model and the computer, which were two chips on a row of their own).
    const stateKey = { 'Waiting for you': 'waiting', Paused: 'paused', Working: 'working', Resting: 'resting' }[state];
    const stateLine = (state === 'Working' ? pulse : '<span class="ay-dot" aria-hidden="true"></span>') + '<span>' + state + (asks.length > 1 ? ' · ' + asks.length + ' asks' : '') + (state === 'Resting' && now.next ? ' until ' + time(now.next.at) : '') + '</span>';
    const head = '<header id="ay-header" class="ay-bar" data-state="' + stateKey + '"><span class="ay-avatar">' + avatar + '</span>'
        + '<div class="ay-id"><button type="button" class="ay-name-button" data-rename title="Rename your Actor">' + e(a.name) + '</button><span class="ay-state" data-state="' + state + '">' + stateLine + '</span></div>'
        + '<a class="ay-bar-spend" href="#ay-money" data-jump="ay-money" title="Today’s spending, of your daily cap"><strong>' + money(now.cost_today) + '</strong><small>of ' + capMoney(caps.usd) + '</small></a>'
        + '<button type="button" class="ay-bar-btn' + (a.enabled ? '' : ' is-go') + '" data-action="' + (a.enabled ? 'pause' : 'resume') + '" aria-label="' + (a.enabled ? 'Pause your Actor' : 'Resume your Actor') + '" title="' + (a.enabled ? 'Pause' : 'Resume') + '">' + kit.icon(a.enabled ? 'pause' : 'play') + '<span>' + (a.enabled ? 'Pause' : 'Resume') + '</span></button>'
        + '<details class="ay-more"><summary class="ay-bar-btn ay-bar-btn--icon" aria-label="More: its model and its computer" title="More">' + kit.icon('more') + '</summary><div class="ay-more-pop">'
        + '<button type="button" class="ay-more-item" data-ovk-sheet="#ay-brain">' + kit.icon('spark') + '<span><b>Model</b><small>' + e(model) + '</small></span></button>'
        + '<button type="button" class="ay-more-item" data-jump="ay-computer">' + kit.icon('computer') + '<span><b>Computer</b><small>' + e(pc) + '</small></span></button>'
        + '</div></details></header>';
    const screen = session ? '<div class="ay-screen" data-session="' + e(session) + '"><img id="ay-screen" src="/api/v1/me/actor/computer/still" alt="Your Actor’s live computer screen" tabindex="0"><div class="ay-screen-note" role="status"></div></div><div class="ay-actions">' + button('Take over', 'data-take') + button('Watch full screen', 'data-fullscreen') + '<button type="button" class="ovk-btn" data-back hidden>Hand back</button></div><form id="ay-type" hidden>' + input('text','Type on its screen','autocomplete="off" type="password" maxlength="8000"') + '<button class="ovk-btn">Type</button>' + button('Enter','data-key="Return"') + button('Tab','data-key="Tab"') + button('Backspace','data-key="BackSpace"') + '</form>' : '';
    const next = now.next ? '<p class="ay-next">Next: ' + e(now.next.text) + ' · ' + time(now.next.at) + '</p>' : '<p class="ay-next">' + (goals.length ? 'No goal is due right now.' : 'Give it a goal and it starts working.') + '</p>';
    const spend = '<div class="ay-spend"><span>Today <strong>' + money(now.cost_today) + '</strong> of ' + capMoney(caps.usd) + '</span><progress value="' + Math.min(Number(now.cost_today || 0), caps.usd) + '" max="' + (caps.usd || 1) + '" aria-label="Today’s spending"></progress></div>';
    const rawRunBrain = activeRun?.model_override || activeRun?.brain || a.brain;
    const runBrain = rawRunBrain === 'own:node' ? 'own:link' : rawRunBrain;
    const runOption = (id,label) => '<option value="'+e(id)+'" '+(runBrain===id?'selected':'')+'>'+e(label)+'</option>';
    // The model for the next step: one row inside Now (the label says what it changes, so the button is one word), grouped by
    // who runs it, named as the chat's model menu names them ("Your OpenAI key", "Your computer").
    const OWN_KEYS = [['openai','Your OpenAI key'],['anthropic','Your Anthropic key'],['deepseek','Your DeepSeek key'],['google','Your Google key'],['openrouter','Your OpenRouter key'],['mistral','Your Mistral key']];
    const runModel = modelSwitch && a.active_task ? '<form id="ay-run-model" class="ay-run-model" data-task="'+e(a.active_task)+'"><label for="ay-run-model-pick">Model for the next step</label>'
        + '<div class="ay-run-model-row"><select id="ay-run-model-pick" name="model">'
        + '<optgroup label="On OpenVibe">' + runOption('auto','Automatic') + runOption('openvibe','OpenVibe') + models.map(m=>runOption(m.id,m.name||m.id)).join('') + '</optgroup>'
        + '<optgroup label="Your own keys">' + OWN_KEYS.map(([p,label])=>runOption('own:'+p,label)).join('') + '</optgroup>'
        + '<optgroup label="Your own machines">' + runOption('own:link','Your computer') + '</optgroup>'
        + '</select><button class="ovk-btn ovk-btn--quiet">Switch</button></div>'
        + '<p class="ay-run-model-note">Steps already run keep the model and cost they used. A tool the new model cannot use stays off.</p></form>' : '';
    // Who can open the run is what the sharing system says now (data.run_share, read on every render): a run starts as
    // the person's default for new runs, which may be Everyone. Unknown (a failed lookup, a run not registered yet) makes
    // no claim. The sheet's title is the run's question, as the sheet's own API describes it, not the moving step text.
    const shareOf = data.run_share || {};
    const audienceNote = AUDIENCE_TEXT[shareOf.audience] ? ' Who can open it: <strong>' + e(AUDIENCE_TEXT[shareOf.audience]) + '</strong>.' : ' Open the Share sheet to see who can open it.';
    const runShare = a.active_task ? '<p class="ay-share-run"><button type="button" class="ovk-btn ovk-btn--quiet ay-share" data-ov-share-sheet data-kind="run" data-id="' + e(a.active_task) + '" data-title="' + e(String(shareOf.title || a.name || 'Agent run').slice(0, 90)) + '">Share this run</button><span class="ay-muted" data-run-audience="' + e(shareOf.audience || 'unknown') + '">' + audienceNote + '</span></p>' : '';
    // What you told it that it has not read yet (plan 55): numbered in the order its next step reads them, each with Remove.
    // Once a run reads one it leaves this list for "You told it" below; one that was read cannot be taken back.
    const clipped = v => { const x = String(v || ''); return x.length > 280 ? x.slice(0, 279) + '…' : x; };
    const queued = queue.length ? '<section id="ay-queue" class="ay-queue" aria-labelledby="ay-queue-h"><h3 id="ay-queue-h">Waiting to be read <span class="ovk-badge">' + queueTotal + '</span></h3>'
        + '<p class="ay-muted">' + (state === 'Working' ? 'It reads these in order at its next step.' : 'It reads these in order when it next works.') + '</p><ol class="ay-queue-list">'
        + queue.map((m, i) => '<li data-message="' + e(m.id) + '"><span class="ay-queue-n" aria-hidden="true">' + (i + 1) + '</span><p>' + e(clipped(m.text))
            + ((m.attachments || []).length ? ' <small>· ' + m.attachments.length + (m.attachments.length === 1 ? ' file' : ' files') + '</small>' : '') + '</p>'
            + '<button type="button" class="ovk-btn ovk-btn--quiet" data-unqueue="' + e(m.id) + '" aria-label="Remove message ' + (i + 1) + '">Remove</button></li>').join('')
        + '</ol>' + (queueTotal > queue.length ? '<p class="ay-muted">' + (queueTotal - queue.length) + ' more after these. They show here as it reads or you remove the ones above.</p>' : '') + '</section>' : '';
    const nowHtml = card('ay-now','Now', screen + '<p class="ay-current">' + (state === 'Working' ? pulse : '') + e(now.current_step || state) + '</p>' + runShare + (now.looking_at ? '<p class="ay-looking">' + thread.icon('read') + e(now.looking_at) + '</p>' : '') + queued + runModel + (a.active_task && plan && plan.task_id === a.active_task ? planCard(plan) : '') + '<ol class="ay-steps">' + (now.last_three_steps || []).map(j => '<li>' + time(j.created_at) + '<span>' + e(j.text) + '</span></li>').join('') + '</ol>' + next + (state === 'Resting' && now.next ? button('Do it now','data-action="do-now"',true) : '') + spend,
        // What the card is about: the state and the assignment in hand. you.js keeps a card showing an error only while
        // this is unchanged, so a refusal of "Do it now" goes once another tab or the scheduler has it working.
        ' data-ay-state="' + e(stateKey + ':' + (a.active_task || '')) + '"');
    // Plan item 250: today's own limit stopped it. The Ask names that limit and raises only it, only for today.
    const limitWord = { usd: ['money', capMoney], minutes: ['minutes', n => Number(n) + ' min'] };
    const stopHtml = stop && limitWord[stop.limit] ? '<article class="ay-ask" data-limit-ask="' + e(stop.limit) + '"><h3>Today’s ' + limitWord[stop.limit][0] + ' limit stopped your Actor.</h3>'
        + '<p class="ay-muted">It used ' + e(limitWord[stop.limit][1](stop.used)) + ' of ' + e(limitWord[stop.limit][1](stop.cap)) + ' today. Your saved limit stays the same; tomorrow starts fresh.</p><div class="ay-actions">'
        + button('Raise to ' + limitWord[stop.limit][1](stop.to) + ' for today', 'data-limit="' + e(stop.limit) + '" data-limit-day="' + e(stop.day) + '" data-limit-to="' + e(stop.to) + '" data-limit-actor="' + e(a.id) + '"', true)
        + button('Not now', 'data-limit="' + e(stop.limit) + '" data-limit-day="' + e(stop.day) + '" data-limit-actor="' + e(a.id) + '" data-limit-not-now') + '</div></article>' : '';
    const count = asks.length + (stopHtml ? 1 : 0);
    // Each Ask carries its id (data-ask), the limit Ask its limit (data-limit-ask), so the page's refresh puts focus back only on the same Ask's control (you.js keyOf).
    // An approve_action's Decline and every Ask's Not now both decline it; each carries its own word (data-option) as well, so
    // neither is the other's twin when the refresh gives the focus back (you.js covers). It is a mark only: you.js never sends it.
    const asksHtml = count ? card('ay-asks','Asks <span class="ovk-badge">' + count + '</span>', stopHtml + asks.map(q => '<article class="ay-ask" data-ask="' + e(q.id) + '"><h3>' + e(q.text) + '</h3>' + (q.evidence?.text ? '<blockquote>' + e(q.evidence.text) + '</blockquote>' : '') + '<div class="ay-actions">' + q.options.map(o => q.kind === 'sign_in' && o !== 'Done' ? button('Sign in on its screen','data-sign-in',true) : q.kind === 'approve_action' && o !== 'Approve' ? button(o,'data-decline="' + e(q.id) + '" data-option="' + e(o) + '"') : button(o,'data-answer="' + e(q.id) + '" data-text="' + e(o) + '"',true)).join('') + button('Not now','data-decline="' + e(q.id) + '" data-option="Not now"') + '</div>' + (q.kind === 'answer_question' ? '<form data-answer-form="' + e(q.id) + '">' + input('text','Your answer','required maxlength="4000"') + '<button class="ovk-btn">Answer</button></form>' : '') + '</article>').join('')) : '<div id="ay-asks" hidden></div>';
    // The composer is docked at the bottom of the screen, above the app's bar: it was a card half way down the page, and
    // its note was drawn over the page under it. What the person said, and what came back, is a section of its own.
    const tellWord = state === 'Waiting for you' ? 'Answer, or tell it something…' : state === 'Working' ? 'Steer it: say what to change…' : 'Tell your Actor something…';
    const dock = '<div class="ay-dock"><div class="ovt ay-thread" data-ov-thread>' + thread.composer({ id:'ay-tell-form',action:'/api/v1/me/actor/tell',placeholder:tellWord,maxlength:4000,attach:{name:'files',accept:'.txt,.md,.csv,.json'} }) + '</div></div>';
    // Only what a run has read: every unread message is the queue's, also those past the 50 it lists.
    const told = messages.filter(m => m.task_id || m.read_at);
    const said = '<section id="ay-tell" class="ay-card ovk-answer ay-said"' + (told.length ? '' : ' hidden') + '><header class="ay-section-head"><h2>You told it</h2></header><div class="ovt ay-thread"><div id="ay-replies">' + told.slice().reverse().map(m => thread.turn({ id:m.id,you:{text:m.text},reply:m.reply ? thread.answer({html:'<p>' + e(m.reply.answer || m.reply.text || '') + '</p>'}) : '<p class="ay-muted">Kept for the next step.</p>' })).join('') + '</div></div></section>';
    const thumbnail = (j) => {
        const src = journalThumbnailPath(j.task_id, j.thumbnail);
        return src ? '<img loading="lazy" alt="Screen from this step" src="' + e(src) + '">' : '';
    };
    function timeline(list) {
        const groups = new Map();
        for (const j of list) { const g = groups.get(j.goal_id) || []; g.push(j); groups.set(j.goal_id,g); }
        return [...groups].map(([id,rows]) => '<div class="ay-goal-journal"><h3>' + e(goals.find(g => g.id === id)?.text || 'Earlier goal') + '</h3><ol class="ay-journal">' + rows.map(j => '<li>' + time(j.created_at) + '<div>' + thumbnail(j) + '<p>' + e(j.text) + '</p>' + (j.task_id ? '<a href="/tasks/' + e(j.task_id) + '">See this step ' + kit.icon('open') + '</a>' : '') + '</div><small>' + money(j.cost_usd) + '</small></li>').join('') + '</ol></div>').join('') || '<p class="ay-muted">Your Actor’s steps will appear here.</p>';
    }
    const earlier = journal.filter(j => j.created_at.slice(0,10) !== today);
    const todayHtml = card('ay-today','Today',timeline(journal.filter(j => j.created_at.slice(0,10) === today)) + (earlier.length ? '<details><summary>Earlier days <span class="ovk-badge">' + earlier.length + '</span></summary>' + timeline(earlier) + button('Load earlier steps','data-earlier data-before="' + e(journal.at(-1)?.id || '') + '"') + '</details>' : ''));
    // Review the day: the runs of each lane with what each cost (its journal receipt), the caps and floor, and the
    // decisions of the day: what still waits for you and what you already decided. It reads only.
    const rv = data.review;
    const runWord = { succeeded: 'Done', failed: 'Did not finish', cancelled: 'Stopped' };
    const decided = { approved: 'You approved', declined: 'You declined', answered: 'You answered' };
    const reviewHtml = rv ? card('ay-review','Review the day', !rv.runs.length && !rv.decisions.decided.length && !rv.decisions.waiting.length
        ? '<p class="ay-muted">' + (rv.today === false ? 'Nothing ran that day.' : 'Nothing ran today yet.') + '</p>'
        : '<div class="ay-money-total"><div><span>Runs</span><strong>' + rv.runs.length + '</strong></div><div><span>Spent</span><strong>' + money(rv.money.spent_usd) + '</strong></div><div><span>Waiting for you</span><strong>' + rv.decisions.waiting.length + '</strong></div></div>'
        + (rv.money.cap_usd == null ? '' : '<p class="ay-muted">Limit ' + money(rv.money.cap_usd) + ' and ' + e(rv.minutes.cap) + ' min a day' + (rv.money.balance_floor_usd > 0 ? ' · keeps ' + money(rv.money.balance_floor_usd) + ' of your balance' : '') + '.</p>')
        + rv.lanes.map(l => '<h3>' + e(l.lane == null ? 'Lane not recorded' : labels[l.lane] || l.lane) + ' <small>' + l.runs + (l.runs === 1 ? ' run' : ' runs') + ' · ' + l.succeeded + ' done · ' + money(l.recorded_usd) + '</small></h3><ol class="ay-journal">'
            // A run's figure is what it cost on this day; a run that also spent on another day shows its whole receipt apart.
            + rv.runs.filter(r => r.lane === l.lane).map(r => '<li>' + time(r.started) + '<div><p><b>' + e(runWord[r.state] || 'Working') + '</b> · ' + e(r.goal_text == null ? 'Goal not recorded' : r.goal_text) + '</p>'
                + (r.started_day && r.started_day !== rv.day ? '<p class="ay-muted">Started ' + e(r.started_day) + '</p>' : '')
                + (r.outcome ? '<p class="ay-muted">' + e(r.outcome.slice(0, 280)) + '</p>' : '') + '</div><span>' + money(r.day_usd ?? r.recorded_usd)
                + (r.day_usd != null && Math.abs(r.recorded_usd - r.day_usd) > 1e-9 ? ' <small>whole run ' + money(r.recorded_usd) + '</small>' : '') + '</span></li>').join('') + '</ol>').join('')
        + (rv.decisions.waiting.length ? '<p><a href="#ay-asks" data-jump="ay-asks">' + rv.decisions.waiting.length + (rv.decisions.waiting.length === 1 ? ' decision waits' : ' decisions wait') + ' for you</a></p>' : '')
        + (rv.decisions.decided.length ? '<h3>You decided</h3><ol class="ay-journal">' + rv.decisions.decided.map(q => '<li>' + time(q.answered && q.answered.at) + '<div><p><b>' + e(decided[q.decision]) + '</b> · ' + e(q.text) + '</p>' + (q.decided_on && q.decided_on !== rv.day ? '<p class="ay-muted">Decided ' + e(q.decided_on) + '</p>' : '') + '</div><span></span></li>').join('') + '</ol>' : '')) : '';
    const goalsHtml = card('ay-goals','Goals','<div class="ay-goal-grid">' + goals.map(g => '<article class="ay-goal"><header>' + thread.icon('step') + '<span>' + e(labels[g.lane]) + '</span><label class="ay-switch"><input type="checkbox" role="switch" aria-label="' + e(g.text) + '" data-goal-toggle="' + e(g.id) + '" ' + (g.enabled ? 'checked' : '') + '><span>' + (g.enabled ? 'On' : 'Off') + '</span></label></header><h3>' + e(g.text) + '</h3><p class="ay-muted">' + (g.schedule ? e(g.schedule.days.map(d => ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d]).join(', ')) + ' · ' + g.schedule.start + ':00–' + g.schedule.end + ':00 · ' + e(g.schedule.zone) : 'Every ' + (g.every_minutes / 60) + ' hours') + ' · ' + money(g.budget.usd) + '/day</p><p>' + e(g.last_result || 'Ready for its first step.') + '</p><footer><small>' + Number(g.successes || 0) + ' results</small>' + button('Edit','data-edit-goal="' + e(g.id) + '" data-goal="' + e(JSON.stringify(g)) + '"') + '</footer></article>').join('') + '</div>' + (goals.length ? button('Add a goal','data-ovk-sheet="#ay-lanes"',true)
        : '<div class="ay-starters"><p class="ay-starters-lede">Give it one goal. It works on it every day, inside a budget you set, and asks before anything you list.</p><div class="ay-starter-row">'
            + [['find_work','Find work','It looks for roles that fit you and brings the best three.','flag'],['brief_me','Brief me','A short morning read on what you follow.','book'],['watch_deals','Watch for deals','It watches a price and tells you when it drops.','tag']].map(([l,t,d,ic]) => '<button type="button" class="ay-starter" data-lane="' + l + '"><span class="ay-starter-i" aria-hidden="true">' + kit.icon(ic) + '</span><span><b>' + t + '</b><small>' + d + '</small></span></button>').join('')
            + '</div>' + button('Something else','data-ovk-sheet="#ay-lanes"') + '</div>'));
    // Daily limits: what it may spend, how long it may work and how many assignments it may start each day (UTC).
    // An empty count means no count limit; money and minutes still hold. The server refuses a change mid-assignment.
    // The fields show exactly what was saved (any precision the server accepts, so $0.016 or 1.5 minutes is not rounded
    // or refused by the browser), and only the fields you change are sent (you.js), so two open tabs keep each other's
    // edits. The page's refresh replaces #ay-limits-status (today's use) and leaves an unsaved draft in the fields.
    // Minutes are active minutes, live while a run works (day.now), shown to a tenth and never rounded up past the limit.
    // The line of today's use reads today's limits (caps, plan 250: with a raise for today in them); the fields are the
    // saved limits, which a raise never changes.
    const saved = a.caps || {}, raised = caps.usd !== saved.usd || caps.minutes !== saved.minutes;
    const runsToday = Number(now.runs_today || 0), minutesToday = Math.floor(Number(now.minutes_today || 0) * 10) / 10;
    const limitsHtml = '<form id="ay-limits" class="ay-limits"><h3>Daily limits</h3><div id="ay-limits-status"><p class="ay-muted">Today: ' + money(now.cost_today) + ' of ' + capMoney(caps.usd)
        + ' · ' + minutesToday + ' of ' + Number(caps.minutes || 0) + ' minutes · ' + runsToday + (caps.runs != null ? ' of ' + caps.runs : '') + (runsToday === 1 && caps.runs == null ? ' assignment' : ' assignments') + '. It stops for the day at the first limit it reaches.</p>'
        + (raised ? '<p class="ay-muted">Raised for today only. The saved limits below hold again tomorrow.</p>' : '')
        + (a.active_task ? '<p class="ay-muted">Pause it to change limits while it works.</p>' : '') + '</div><div class="ay-form-grid">'
        + input('usd', 'Money a day (USD)', 'type="number" min="0" max="1000" step="any" required inputmode="decimal" value="' + e(String(Number(saved.usd || 0))) + '"')
        + input('minutes', 'Minutes of work a day', 'type="number" min="0" max="1440" step="any" required inputmode="decimal" value="' + e(String(saved.minutes ?? '')) + '"')
        + input('runs', 'Assignments a day', 'type="number" min="0" max="500" step="1" inputmode="numeric" placeholder="No limit" value="' + e(saved.runs == null ? '' : String(saved.runs)) + '"')
        + '</div><button class="ovk-btn">Save limits</button></form>';
    const moneyHtml = card('ay-money','Money', limitsHtml + '<div id="ay-money-total" class="ay-money-total"><div><span>Model spend today</span><strong>' + money(now.cost_today) + '</strong></div><div><span>Confirmed earnings</span><strong>' + money(earnings.reduce((n,x)=>n+Number(x.usd),0)) + '</strong></div></div><p class="ay-muted"><a href="https://openvibe.network/wallet">Model and computer charges ' + kit.icon('open') + '</a></p><details><summary>Model spending</summary><ul>' + journal.filter(j=>Number(j.cost_usd)>0).map(j=>'<li>' + time(j.created_at) + ' · ' + e(j.text) + ' · ' + money(j.cost_usd) + '</li>').join('') + '</ul></details>' + (a.computer.kind==='openvibe'?'<div id="ay-computer-time"></div>' + button('Show computer time','data-computer-time'):'') + '<h3>This week · cost per result</h3>' + (weekly.map(w => { const n = Number(w.results || 0); return '<div class="ay-week"><span>' + e(labels[w.lane]) + '</span><meter min="0" max="' + Math.max(1,...weekly.map(x=>x.results?Number(x.usd)/x.results:0)) + '" value="' + (n?Number(w.usd)/n:0) + '" aria-label="' + e(labels[w.lane]) + ' cost"></meter><span>' + (n ? money(Number(w.usd)/n) : money(w.usd) + ' · no result yet') + '</span></div>'; }).join('') || '<p class="ay-muted">Your first result starts the weekly view.</p>') + '<details><summary>Confirmed earnings <span class="ovk-badge">' + earnings.length + '</span></summary><ul>' + earnings.map(x=>'<li>' + e(x.text) + ' · ' + money(x.usd) + '</li>').join('') + '</ul></details><form id="ay-earn">' + input('text','What did you earn?','required maxlength="500" placeholder="A paid project"') + input('usd','Amount in USD','type="number" min="0.01" step="0.01" required') + '<label class="ay-check"><input name="confirmed" type="checkbox" required> I received this money</label><button class="ovk-btn">Add earnings</button></form>');
    // The Add return is a form suggestion only. Keep the saved placement until the owner presses Save.
    const returned = typeof viewer.machine === 'string' && /^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(viewer.machine) ? viewer.machine : '';
    const machineChoice = returned || a.computer.machine_id || '';
    const selectedKind = returned ? 'link' : a.computer.kind;
    // 2026-11-15 (the owner's shot of openvibe.actor/you: "No computer" twice, a plain select, Save beside a second "Add a
    // computer", "Sign in to choose a computer" while signed in): where it works is three cards; your computers show only
    // for "Your computer" (the shared picker, which has its own Add); Save saves.
    // 12-23 (plan 55): the shared picker rests every submit button inside its form while you have no Link computer, so
    // Save was held for "No computer" and "An OpenVibe computer" too, with the picker hidden. Save sits just outside the
    // form (form="ay-computer-form"), and you.js rests it only while "Your computer" is chosen with none to pick.
    const choice = (k, t, d, ic) => '<label class="ay-place"><input type="radio" name="kind" value="' + k + '"' + (selectedKind === k ? ' checked' : '') + '><span class="ay-place-i" aria-hidden="true">' + kit.icon(ic) + '</span><span><b>' + t + '</b><small>' + d + '</small></span></label>';
    const computerHtml = card('ay-computer','Computer','<form id="ay-computer-form"><fieldset class="ay-places"><legend>Where your Actor works</legend>'
        + choice('none', 'No computer', 'It answers and plans, and asks you to do the clicking.', 'pause')
        + choice('openvibe', 'An OpenVibe computer', 'A private desk on OpenVibe, ready now.', 'cloud')
        + choice('link', 'Your computer', 'One of yours, through OpenVibe Link.', 'computer')
        + '</fieldset><div class="ay-machines" data-ov-machines data-needs="desktop" data-name="machine_id" data-value="' + e(machineChoice) + '"></div></form><button form="ay-computer-form" class="ovk-btn ovk-btn--primary" data-computer-save>Save</button><h3>Signed in to</h3><div id="ay-sites"><p class="ay-muted">' + (a.computer.kind==='openvibe'?'Open saved sites to see its sign-ins.':'Sign-ins stay on your selected computer.') + '</p></div>' + (a.computer.kind==='openvibe'?button('Show saved sites','data-sites'):'') + '<details><summary>Take-over history</summary><div id="ay-history"><p class="ay-muted">' + (session?'Open the history to see who used this screen.':'No computer is open.') + '</p></div>' + (a.computer.kind==='openvibe'?button('Show history','data-history'):'') + '</details>');
    // Both Link labels are one choice: a saved `own:link` marks the day picker's `own:node` button too (and vice versa).
    const modelButton = (id, text, sub='') => '<button type="button" class="ay-model ovk-btn ovk-btn--quiet" data-brain="' + e(id) + '"><span>' + e(text) + '</span><small>' + e(sub) + '</small>' + ((a.brain===id || (a.brain==='own:link' && id==='own:node') || (a.brain==='own:node' && id==='own:link'))?'<span aria-label="Selected">✓</span>':'') + '</button>';
    const brain = kit.sheet({id:'ay-brain',title:'Brain',body:'<p>From the next step.</p><label>Use for<select id="ay-brain-goal" data-actor-brain="' + e(a.brain || 'auto') + '"><option value="">Your Actor</option>' + goals.map(g=>'<option value="' + e(g.id) + '" data-brain-override="' + e(g.brain_override || '') + '">' + e(g.text) + '</option>').join('') + '</select></label>' + modelButton('auto','Auto','Recommended') + '<h3>OpenVibe</h3>' + modelButton('openvibe','OpenVibe','Chooses a model for the step') + models.filter(m=>!/uncensored|18\+/i.test(JSON.stringify(m))).map(m=>modelButton(m.id,m.name||m.id,m.hourly_usd!=null?money(m.hourly_usd)+'/hour of work':require('../runtime/ai-catalog').priceDescription(m.output_nano_usd_per_m))).join('') + '<h3>Your keys</h3><p class="ay-muted">No OpenVibe model charge. Your provider may bill you.</p>' + ['openai','anthropic','deepseek','google','openrouter','mistral'].map(p=>modelButton('own:'+p,p[0].toUpperCase()+p.slice(1))).join('') + '<a href="/models">Manage your keys ' + kit.icon('open') + '</a><h3>Your plans</h3><a class="ovk-btn ovk-btn--quiet" href="https://openvibe.codes">Connect your Codex plan ' + kit.icon('open') + '</a> <a class="ovk-btn ovk-btn--quiet" href="https://openvibe.codes">Connect your Claude Code plan ' + kit.icon('open') + '</a>' + (a.adult_opt_in?'<h3>Uncensored · 18+</h3>' + models.filter(m=>/uncensored|18\+/i.test(JSON.stringify(m))).map(m=>modelButton(m.id,m.name||m.id)).join(''):'') + '<h3>Local</h3>' + modelButton('own:node','Your Link computer','No model charge') + '<label class="ay-check"><input type="checkbox" data-adult ' + (a.adult_opt_in?'checked':'') + '> I am 18 or older and want to see adult models</label>'});
    const lanes = kit.sheet({id:'ay-lanes',title:'What should your Actor do?',body:'<div class="ay-lanes">' + ['find_work','earn_gig','grow_channel','brief_me','watch_deals'].map(l=>'<button type="button" class="ay-lane ovk-btn" data-lane="' + l + '">' + thread.icon('step') + '<span>' + labels[l] + '</span></button>').join('') + '</div>' + button('Something else','data-lane="custom"')});
    const editor = kit.sheet({id:'ay-goal-editor',title:'Your goal',body:'<form id="ay-goal-form"><input name="id" type="hidden"><label>Goal<textarea name="text" required maxlength="4000" placeholder="Tell it what a good result looks like"></textarea></label><label>Kind<select name="lane">' + Object.entries(labels).map(([k,v])=>'<option value="' + k + '">' + v + '</option>').join('') + '</select></label><fieldset><legend>Days</legend><div class="ay-days">' + ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map((d,i)=>'<label><input type="checkbox" name="day" value="' + i + '" checked>' + d + '</label>').join('') + '</div></fieldset><div class="ay-form-grid">' + input('start','From hour','type="number" min="0" max="23" value="9" required') + input('end','Until hour','type="number" min="1" max="24" value="18" required') + input('zone','Time zone','value="UTC" required') + input('hours','Every (hours)','type="number" min="0.1" max="8760" step="0.1" value="24" required') + input('usd','Daily budget (USD)','type="number" min="0" max="1000" step="0.01" value="0.25" required') + input('minutes','Minutes per day','type="number" min="0" max="1440" value="20" required') + '</div><label>Ask me before (one per line)<textarea name="asks_before" rows="3"></textarea></label><div class="ay-actions"><button class="ovk-btn ovk-btn--primary">Save goal</button>' + button('Delete goal','data-delete-goal hidden') + '</div></form>'});
    const tab = (id, text, ic) => '<a class="ay-tab" href="#' + id + '" data-jump="' + id + '">' + kit.icon(ic) + '<span>' + text + '</span></a>';
    const tabs = '<nav class="ay-tabs" aria-label="On this page">' + tab('ay-today','Today','clock') + tab('ay-goals','Goals','flag') + tab('ay-money','Money','coin') + tab('ay-computer','Computer','computer') + '</nav>';
    return '<div class="ay-page" data-actor-page data-state="' + stateKey + '">' + head + '<p id="ay-notice" role="status" aria-live="polite"></p><div class="ay-layout">' + asksHtml + nowHtml + tabs + (goals.length ? todayHtml + reviewHtml + goalsHtml : goalsHtml + todayHtml + reviewHtml) + said + moneyHtml + computerHtml + '</div>' + dock + brain + lanes + editor + '</div>';
}
function router(ctx) {
    const r = require('../http/router').asyncRouter();
    // The menu's "Name, face and rules" pointed at /me (the owner, 11-15: "editing your actors like broken"): your Actor
    // is /you; /me goes there, with its query and its anchor kept by the browser.
    r.get('/me',(req,res)=>{ const q=req.originalUrl.indexOf('?'); res.redirect(301,'/you'+(q>=0?req.originalUrl.slice(q):'')); });
    r.get('/you',async(req,res)=>{
        if(req.viewer?.kind!=='user'||!req.viewer.subject) return res.redirect('/auth/login?next=%2Fyou');
        const data = await ctx.day.pageData('user:'+req.viewer.subject);
        res.set('Cache-Control','private, no-store');
        const body = render(data,{ ...req.viewer, machine: req.query.machine });
        if(req.query.fragment==='1') return res.type('html').send(body);
        send(res,200,{title:'Your Actor',viewer:req.viewer,config:ctx.config,path:'/you',body:raw(body),styles:['kit.css','thread.css','ov-share.css'],css:['css/you.css'],sharedScripts:['kit-web.js','ov-thread.js','ov-share.js'],scripts:['js/you.js']});
    });
    return r;
}
module.exports={render,router};
