'use strict';

/**
 * Public pages: the home page (give Actor a task), your tasks and one task (live progress, the answer, its cost and why
 * that agent), the agents (Actor as "OpenRouter for agents": every agent system with its rate card), the API reference
 * and the update log. Crawl artifacts (robots.txt, sitemap.xml, llms.txt, llms-full.txt, JSON-LD) are http/discovery.js.
 *
 * Every page works without JavaScript: the task form is a plain POST, a running task's page refreshes itself, and
 * public/js/task.js only adds the live stream on top. What is shown is read, never restated: the agents and their
 * prices are server/agents/catalog.js, the free tier is the running config.
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const cache = require('openvibe-shared/cache-policy');
const { asyncRouter } = require('./router');
const { createDiscoveryRoutes, homeJsonLd } = require('./discovery');
const { sameOrigin } = require('./principal');
const { html, raw, table, notice, time, badge } = require('../render/html');
const { leftLine } = require('../tasks/allowance');
const { foldBlock } = require('../render/short');
const { send } = require('../render/layout');
const { markdown } = require('../render/markdown');
const store = require('../tasks/store');
const handoffs = require('../tasks/handoff');
const approvalFollow = require('../tasks/approval-follow');
const { createTask } = require('../tasks/create');
const retries = require('../tasks/again');
const catalog = require('../agents/catalog');
const looks = require('../agents/looks');
const placements = require('../agents/placements');
const { MODES } = require('../agents/router');
const seo = require('openvibe-shared/seo');
const { findArtifact, sendArtifact, isJournalPicture } = require('../runtime/artifacts');
const trace = require('../runtime/trace');
const { MAX_EDITED_STEPS } = require('../runtime/loop');

/** What a step edit did (plan 247), said in the steps form after the form's own POST. */
const STEPS_NOTICE = {
    done: { text: 'Your steps are in the plan: the agent works through them from its next step.', tone: 'ok' },
    queued: { text: 'Your steps are waiting for the agent to finish getting ready; the plan shows them once it takes them. If the task restarts before then, send them again.', tone: 'info' },
    empty: { text: 'Those steps could not be changed: write at least one step.', tone: 'warn' },
    gone: { text: 'Those steps could not be changed: the task is no longer working through its plan.', tone: 'warn' },
};
const benchOffers = require('../tasks/bench-offers');
const compareRuns = require('../tasks/compare');
const confidence = require('../runtime/brain/confidence');
const { reliabilityOf } = require('../tasks/reliability');
const { recoveryUnsure, RECOVERY_MAX, sessionAccount, seenPartial } = require('../runtime/checkpoint-state');
const taskEvents = require('../../public/js/task-events');
const skills = require('../skills');

const TASK_ID = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
const LOOP_AGENT = 'openvibe-runtime';
// sure > likely > unverified > unsure: a chip shows the best grade any claim citing it received.
const CONF_RANK = { sure: 3, likely: 2, unverified: 1, unsure: 0 };
const CONF_TEXT = { sure: 'sure', likely: 'likely', unverified: 'unverified', unsure: 'unsure' };


const MODE_TEXT = {
    cheapest: 'The lowest cost that can do the task.',
    balanced: 'Cost and speed weighed together. The default.',
    best: 'The highest-quality agents first, then the best of the rest.',
    fastest: 'The quickest typical finish.',
    private: 'Only OpenVibe\'s own hardware: nothing leaves OpenVibe.',
};
const MODE_LABEL = { cheapest: 'Cheapest', balanced: 'Balanced', best: 'Best', fastest: 'Fastest', private: 'Private' };
const CLASS_WORD = { answer: 'Answers', lookup: 'Lookups', research: 'Reading pages', web: 'Web search', code: 'Code', robot: 'Your robot', computer: 'Your computer' };
const STATE_KIND = { queued: '', running: 'info', verifying: 'info', succeeded: 'ok', failed: 'bad', cancelled: '' };
// Your tasks (2026-11-19): what a row says and how it is tinted, and the filters as [key, label, states].
const TASK_STATE_WORD = { queued: 'Waiting to start', running: 'Working', verifying: 'Checking', needs_you: 'Needs you', succeeded: 'Done', failed: 'Didn\'t finish', cancelled: 'Cancelled' };
const ROW_KIND = { queued: 'wait', running: 'live', verifying: 'live', needs_you: 'you', succeeded: 'ok', failed: 'bad', cancelled: 'off' };
// A run whose Codes hand-off Actor did not see end (tasks/handoff.js) says "Not finished" and is left out of "Done".
const TASK_FILTERS = [
    ['all', 'All', null],
    ['working', 'Working', ['queued', 'running', 'verifying']],
    ['needs_you', 'Needs you', ['needs_you']],
    ['done', 'Done', ['succeeded'], { finished: true }],
    ['stopped', 'Didn\'t finish', ['failed', 'cancelled']],
];
// What it does for you (the owner, 2026-11-09: the old examples, a flight, a desk, Lisbon, "suck"; lead with work,
// money, a channel, a brief and building things; Actor v3 plan). Every one runs on today's engine: web and OpenVibe
// search, reading pages, writing, files, Watch and coding. Grouped by the lane the Actor v3 plan names.
const EXAMPLES = [
    'Find 10 remote junior video editing jobs posted this week on OpenVibe.Work and the web. Rank them by fit, then write a short tailored cover letter for the best three. Do not apply: show me first.',
    'Look at what the top 10 Fiverr gigs for "stream highlights into YouTube Shorts" charge and promise, then write my gig: a title, three price tiers with what each includes, a description and five search tags.',
    'Give me my morning brief: the three AI stories that matter today, what Bitcoin and the S&P 500 did overnight, and today\'s weather in my city. Under 150 words.',
    'Watch eBay for a used RTX 4090 under $900 and tell me the moment one is listed.',
];

// The cards to start from: the lane as the badge, the card type's icon; a card puts its whole task in the box, ready to
// run or change. What a computer, desk or private task needs is said in the box once that task is chosen (NEEDS).
const TEMPLATES = [
    { group: 'Find me work', badge: 'Work', type: 'post', items: [
        { title: 'Find jobs and draft the applications', text: EXAMPLES[0] },
        { title: 'Rewrite my CV for one job, honestly', text: 'Rewrite my CV for this job post so it matches what they ask for, without inventing anything. The post and my CV: ' },
    ] },
    { group: 'Earn with a gig', badge: 'Earn', type: 'site', items: [
        { title: 'A Fiverr gig, priced from the market', text: EXAMPLES[1] },
        { title: 'Price what I want to sell', text: 'I want to sell these: <list them>. Find what each sells for used on eBay this month, then suggest a price and a listing title for each.' },
    ] },
    { group: 'Grow my channel', badge: 'Channel', type: 'stream', items: [
        { title: 'Where to post about my stream', text: 'Find five places where people talk about <my game> (subreddits, Discord servers, forums), with each one\'s rule on self-promotion, and draft a helpful first post for each.' },
        { title: 'A month of posts in one go', text: 'Write 20 short posts for X and Threads about my streaming channel (<what I stream>), one for each weekday of the next month: useful, funny, no hashtag spam.' },
    ] },
    { group: 'Brief me', badge: 'Brief', type: 'report', items: [
        { title: 'My morning brief', text: EXAMPLES[2] },
    ] },
    { group: 'Watch for it', badge: 'Watch', type: 'cam', items: [
        { title: 'A used RTX 4090 under $900', text: EXAMPLES[3] },
    ] },
    { group: 'Build it', badge: 'Build', type: 'site', items: [
        { title: 'A one-page site for my channel', text: 'Make me a one-page website for my streaming channel: my schedule, my links and a short about section, as a single HTML file I can upload.' },
    ] },
    { group: 'On your computer', badge: 'Computer', type: 'site', needs: 'Needs OpenVibe Link on that computer.', items: [
        { title: 'The ten largest files in your Downloads', text: 'On my computer, list the ten largest files in my Downloads folder.' },
    ] },
    { group: 'On its screen', badge: 'Screen', type: 'cam', needs: 'It opens the page on its screen and hands it to you: you sign in yourself, so it never sees your password, and it stays signed in.', items: [
        { title: 'You sign in on its screen; it reads your account', text: 'On my computer, open the sign-in page of <a site I use> on your desk and hand it to me to sign in; then tell me what my account page shows.' },
    ] },
    { group: 'Private', badge: 'Private', type: 'person', needs: 'Answered on OpenVibe\'s own model; nothing leaves OpenVibe.', items: [
        { title: 'Summarize a note without it leaving OpenVibe', text: 'Summarize the following note in three bullet points, without it leaving OpenVibe:', mode: 'private' },
    ] },
];
const templateHref = (t) => `/?${new URLSearchParams({ task: t.text, ...(t.mode ? { mode: t.mode } : {}) })}#task`;
const NEEDS = new Map(TEMPLATES.flatMap((g) => (g.needs ? g.items.map((t) => [t.text, g.needs]) : [])));

const usd = (n) => (n == null ? '—' : n === 0 ? '$0' : n < 0.01 ? `$${Number(n).toFixed(4)}` : `$${Number(n).toFixed(2)}`);

// ── The task page v2 (Actor v2, stage V2-5): the plan, the evidence behind each claim, the files, the check, honestly ──
// What a tool is called on the page; an unknown one reads as its own name with spaces.
const TOOL_LABEL = {
    search_web: 'Web search', read_page: 'Read a page', search_openvibe: 'OpenVibe search', openvibe_updates: 'OpenVibe updates', wikipedia: 'Wikipedia',
    weather_now: 'Weather', market_quote: 'Market price', currency_convert: 'Currency', time_in: 'Local time',
    convert_time: 'Time zones', geocode: 'Place lookup', place_info: 'Place', sports_scores: 'Sports scores',
    calculate: 'Calculator', make_file: 'File', make_chart: 'Chart', run_tool: 'OpenVibe tool', find_tools: 'Find a tool',
    recall: 'Memory', remember: 'Memory',
    codes_task: 'Coding task', robot_steps: 'Robot', list_my_robots: 'Your robots', list_my_computers: 'Your computers',
    muse_run: 'Muse Code', delegate: 'Sub-agent',
};
const toolLabel = (name) => TOOL_LABEL[name] || String(name || 'tool').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
// The trace fold (stage V2-10): one line per span, at most this many on the page (a phone screen); the API has all.
const TRACE_ROWS = 12;
const TRACE_KIND = { model: 'model', tool: 'tool', check: 'check', judge: 'judge', delegate: 'sub-agent' };
/**
 * A model call whose reasoning used its whole token limit with no answer (plan 258): what came of raising the limit, in
 * the words the task's steps use. `empty` and `not_asked` are calls that gave no answer.
 */
const ROOM_TEXT = {
    answered: (n) => `Its thinking used the whole limit. Asked again with ${n} tokens, it answered.`,
    empty: (n) => `No answer: its thinking used the whole limit, and asked again with ${n} tokens it still gave nothing.`,
    not_asked: () => 'No answer: its thinking used the whole limit, and it was not asked again.',
    failed: (n) => `Its thinking used the whole limit. Asked again with ${n} tokens, that call failed.`,
};
const NO_ANSWER = new Set(['empty', 'not_asked']);
function roomLine(s) {
    const say = ROOM_TEXT[s.answer_room];
    if (!say) return '';
    const n = Number(s.room_tokens) > 0 ? Number(s.room_tokens).toLocaleString('en-US') : 'more';
    return html`<span class="tr-room${NO_ANSWER.has(s.answer_room) ? ' is-empty' : ''}">${say(n)}</span>`;
}
const msText = (n) => {
    const ms = Math.max(0, Number(n) || 0);
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : ago(ms);
};
// A model id as people say it: "deepseek:deepseek-flash" → "DeepSeek Flash", "openai:gpt-5.1" → "GPT-5.1".
const BRANDS = { deepseek: 'DeepSeek', gpt: 'GPT', openai: 'OpenAI', minimax: 'MiniMax', claude: 'Claude', gemini: 'Gemini', qwen: 'Qwen', glm: 'GLM', kimi: 'Kimi' };
// An exact AI Exchange id (org/model[:quant]@revision, D3) is shown as itself: splitting it would hide the org,
// the quant and the revision that the person or the run disclosure named.
const EXACT_MODEL_ID = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?@[A-Za-z0-9._-]+$/;
function modelName(id) {
    const raw = String(id || '');
    if (EXACT_MODEL_ID.test(raw)) return raw;
    const m = raw.split(':').pop().replace(/-\d{4}-\d{2}-\d{2}$/, '');
    if (!m) return 'another model';
    if (/^gpt-/i.test(m)) return `GPT-${m.slice(4)}`;
    return m.split('-').map((w) => BRANDS[w.toLowerCase()] || (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}
const ago = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
};
/** What a tool was asked, in a few words: its query, address or need, else its input as JSON. */
function inputText(input) {
    if (input == null) return '';
    if (typeof input !== 'object') return String(input).slice(0, 160);
    const v = input.query || input.url || input.need || input.place || input.symbol || input.expression || input.name || input.title;
    if (v != null) return String(v).slice(0, 160);
    // Otherwise its plain fields, as words: "to USD · from EUR · amount 7.6".
    const plain = Object.entries(input).filter(([, x]) => x != null && typeof x !== 'object').map(([k, x]) => `${k.replace(/_/g, ' ')} ${x}`);
    return (plain.length ? plain.join(' · ') : JSON.stringify(input)).slice(0, 160);
}
/**
 * The answer's citations as chips: "[E3]" (or "[E3, E5]") becomes a numbered chip that opens what that tool returned,
 * for the ids the ledger has; nothing inside code changes, and an id the ledger does not have stays as written.
 */
function chipify(htmlText, evidence, confidences = null) {
    const known = new Map((evidence || []).map((e) => [String(e.id), e]));
    if (!known.size) return htmlText;
    const chip = (id) => {
        const e = known.get(id);
        const n = id.slice(1);
        // A recall result is a list of the person's memories: when it holds exactly one, the chip opens that memory's
        // row on /memory, with where it came from ("why do you believe this?"); a list opens the evidence block, which
        // links every row.
        const refs = (Array.isArray(e.refs) ? e.refs : []).filter((r) => r && r.kind === 'memory');
        const one = refs.length === 1 ? refs[0] : null;
        const conf = confidences instanceof Map ? confidences.get(String(id)) : null;
        const base = one ? `Memory: ${one.text}` : `Evidence ${n}: ${toolLabel(e.tool)}${inputText(e.input) ? `, ${inputText(e.input)}` : ''}`;
        const label = `${base}${conf ? ` (${CONF_TEXT[conf] || conf})` : ''}`.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
        return `<a class="ev${conf ? ` ev-${conf}` : ''}" href="${one ? `/memory#${one.id}` : `#ev-${id}`}" data-ev="${id}"${conf ? ` data-confidence="${conf}"` : ''} aria-label="${label}" title="${label}">${n}</a>`;
    };
    return String(htmlText).split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>)/).map((part, i) => (i % 2 ? part : part.replace(/\[(E\d{1,3}(?:\s*,\s*E\d{1,3})*)\]/g, (all, ids) => {
        const list = ids.split(/\s*,\s*/);
        return list.every((id) => known.has(id)) ? `<span class="evs">${list.map(chip).join('')}</span>` : all;
    }))).join('');
}
/** The best confidence any claim citing an evidence id received; the chips show it (stage V2-8). */
function claimConfidences(checked) {
    const map = new Map();
    for (const c of (checked && Array.isArray(checked.claims_detail) ? checked.claims_detail : [])) {
        for (const id of (Array.isArray(c.evidence) ? c.evidence : [])) {
            const key = String(id);
            const prev = map.get(key);
            if (!prev || (CONF_RANK[c.confidence] || 0) > (CONF_RANK[prev] || 0)) map.set(key, c.confidence || 'unverified');
        }
    }
    return map;
}

const perM = (n) => (n === 0 ? 'free' : `$${Number(n).toFixed(2)}`);
const priceText = (rc) => (rc.input_usd_per_mtok === 0 && rc.output_usd_per_mtok === 0 ? 'Free (OpenVibe hardware)' : `${perM(rc.input_usd_per_mtok)} in · ${perM(rc.output_usd_per_mtok)} out per 1M tokens${rc.per_call_usd ? ` · ${usd(rc.per_call_usd)} a search` : ''}`);

/**
 * The trace fold under the steps (stage V2-10): closed by default, one line per model, tool, check, judge or sub-agent
 * call, indented under the delegate it belongs to, with its time and cost. A failed span says "failed" in words. At
 * most one phone screen of rows; the full list is the task's trace API. Server-rendered, so it works without JS.
 */
function traceBlock(spans, taskId, id = 'trace') {
    if (!spans.length) return '';
    const totals = trace.totals(spans);
    const byId = new Map(spans.map((s) => [s.id, s]));
    const depthOf = (s) => {
        let depth = 0;
        let cur = s;
        const seen = new Set();
        while (cur && cur.parent_id && byId.has(cur.parent_id) && !seen.has(cur.id) && depth < 4) {
            seen.add(cur.id);
            depth += 1;
            cur = byId.get(cur.parent_id);
        }
        return depth;
    };
    const shown = spans.slice(0, TRACE_ROWS);
    const failed = spans.filter((s) => s.ok === false).length;
    const empty = spans.filter((s) => NO_ANSWER.has(s.answer_room)).length;
    const nameOf = (s) => (s.kind === 'model' || s.kind === 'check' || s.kind === 'judge' ? modelName(s.name) : toolLabel(s.name));
    return html`<details class="trace" id="${id}">
<summary><span>Trace</span><span class="muted">${spans.length} call${spans.length === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}${empty ? `, ${empty} with no answer` : ''}</span></summary>
<ol class="trace-list">${shown.map((s) => html`<li class="tr tr-${s.kind} tr-d${depthOf(s)}${s.ok === false ? ' is-bad' : ''}"${s.error_code ? raw(` title="${String(s.error_code).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}"`) : ''}>
<span class="tr-name">${nameOf(s)}</span><span class="tr-kind">${TRACE_KIND[s.kind] || s.kind}</span><span class="tr-ms">${msText(s.ms)}</span><span class="tr-cost">${usd(s.cost_usd)}</span>${s.ok === false ? html`<span class="tr-bad">failed</span>` : ''}${roomLine(s)}
</li>`)}</ol>
${spans.length > shown.length ? html`<p class="trace-more muted">And ${spans.length - shown.length} more call${spans.length - shown.length === 1 ? '' : 's'} in <a href="/api/v1/tasks/${taskId}/trace">the full trace</a>.</p>` : ''}
<p class="trace-tot"><span>Model ${usd(totals.model_cost_usd)}</span><span>Tools ${usd(totals.tool_cost_usd)}</span><span>Time ${msText(totals.ms)}</span></p>
</details>`;
}

/** The Bench offer button on a finished task, or the offer it already made and its withdraw form. */
function benchBlock(row, offer) {
    if (offer) {
        return html`<section class="bench" id="bench"><p><b>Offered as a Bench case.</b> <span class="muted small">Its task and answer were offered to OpenVibe.Bench; nothing else was shared.</span></p>
<form method="post" action="/tasks/${row.id}/bench-offer/withdraw"><button class="sc-btn" type="submit">Withdraw the offer</button></form></section>`;
    }
    return html`<p class="bench-line" id="bench"><a class="sc-btn" href="/tasks/${row.id}/offer-bench">Offer as a Bench case</a> <span class="muted small">Share this task and its answer with OpenVibe.Bench. Evidence, files, memory and the trace are never shared.</span></p>`;
}

// ── Durable runs (stage V2-9): saved steps, fork, compare ──
const FORK_TIER = { fast: 'Fast', smart: 'Smart', best: 'Best' };
const tierFactor = (tier) => (tier === 'fast' ? 0.6 : tier === 'best' ? 3 : 1);
const shortText = (text, n) => { const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * What a fork will likely cost, from the run it forks: the parent's own cost per turn, the turns it still had after
 * the chosen step, and a multiplier for the tier picked. An estimate, shown before anything runs; the task's own
 * allowance is the hard cap and the meter is the truth.
 */
function forkEstimate(row, checkpoint, tier = 'smart') {
    const result = row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) : null;
    const turns = Math.max(1, Number(result && result.turns) || 1);
    const perTurn = (Number(row.cost_usd) || 0) / turns;
    const after = Math.max(2, turns - Number(checkpoint && checkpoint.step ? checkpoint.step : 0) + 2);
    const estimate = Math.max(0.0005, perTurn * after * tierFactor(tier));
    return Math.min(estimate, Number(row.budget_task) || 0.05);
}

/** The plan instruction a fork of this step starts from: the step in hand, else the run's own task. */
function stepInstruction(row, checkpoint) {
    const plan = checkpoint && checkpoint.state && checkpoint.state.plan;
    const steps = plan && Array.isArray(plan.steps) ? plan.steps : [];
    const active = steps.find((s) => s && s.state === 'active') || steps[0];
    return active && active.goal ? String(active.goal) : String(row.task || '');
}

/** A span's readable name, for the saved step it belongs to. */
function spanLabel(span) {
    if (!span) return 'the step';
    return span.kind === 'model' || span.kind === 'check' || span.kind === 'judge' ? modelName(span.name) : toolLabel(span.name);
}

/** The saved steps of a finished task, each with a "Fork from here" of its own. */
function savedStepsBlock(row, saved, spans) {
    if (!saved || !saved.length) return '';
    // 11-18 (the owner's phone: a Fork button on every saved step, the page full of them): folded to one line until opened.
    return html`<details class="saved saved-fold" id="steps"><summary><h2 id="h-steps">Steps saved</h2><span class="muted small">${saved.length} · fork one to run on from it</span></summary>
<p class="muted small">Every step is checkpointed. Fork any step to run on from it with one change: another tier, one tool off the allowed list, or an edited instruction.</p>
<ol class="saved-list">${saved.map((cp) => {
        const here = (spans || []).filter((sp) => Number(sp.step) === Number(cp.step));
        const last = here[here.length - 1];
        return html`<li class="saved-step"><span class="saved-n">Step ${cp.step}</span><span class="saved-what">${last ? spanLabel(last) : 'saved'}</span><span class="muted small saved-at">${time(cp.created_at)}</span><a class="sc-btn saved-fork" href="/tasks/${row.id}/fork?step=${cp.step}">Fork from here</a></li>`;
    })}</ol>
</details>`;
}

/**
 * What this run read and did (plan 18, AW-06), for its owner: the finished tool reads and actions its newest checkpoint
 * credits to this task, by attempt when it was picked up again. A fork's inherited work and work whose run is not known
 * are named apart and never counted here. A checkpoint that does not open says so instead of guessing.
 */
function sessionAccountBlock(account) {
    if (!account) return '';
    const head = html`<h2 id="h-account">What this run read and did</h2>`;
    if (account.unreadable) {
        return html`<section class="saved session-account" id="session-account" aria-labelledby="h-account">${head}
<p class="muted small">Its saved steps could not be read, so its reads and actions are not shown.</p></section>`;
    }
    const part = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
    const both = ({ reads, actions }) => [part(reads, 'read'), part(actions, 'action')].join(' and ');
    const any = (c) => c.reads > 0 || c.actions > 0;
    const { total, attempts, inherited, unknown, unsettled = 0, unclear = 0, partial = false } = account;
    if (!any(total) && !any(inherited) && !any(unknown) && !unsettled && !partial) return '';
    const label = (a) => (a === null ? 'A run not written down' : a === 0 ? 'First run' : `Picked up again (${a})`);
    const apart = [
        any(inherited) ? `${both(inherited)} from the run it was forked from` : '',
        any(unknown) ? `${both(unknown)} whose run is not known` : '',
        // Started and never returned (a stop, a cancel or a restart inside it): it may have happened. One whose recorded
        // result is an error, a timeout or a wait for the person is not clear either (store.actionOutcomes 'unknown').
        unsettled - unclear > 0 ? `${part(unsettled - unclear, 'action')} whose outcome is not recorded` : '',
        unclear ? `${part(unclear, 'action')} that ended without a clear result` : '',
    ].filter(Boolean);
    const counted = any(total) ? `${partial ? 'At least ' : ''}${both(total)}.`
        : (partial ? 'Its own reads and actions could not all be counted.' : 'No reads or actions of its own yet.');
    return html`<section class="saved session-account" id="session-account" aria-labelledby="h-account">${head}
<p class="account-total">${counted}</p>
${partial ? html`<p class="muted small">Older reads and actions were not all recorded, so it may have done more than this.</p>` : ''}
${attempts.length > 1 || (attempts.length === 1 && attempts[0].attempt !== 0) ? html`<ul class="account-attempts muted small">${attempts.map((a) => html`<li>${label(a.attempt)}: ${both(a)}</li>`)}</ul>` : ''}
${apart.length ? html`<p class="muted small">Not counted here: ${apart.join('; ')}.</p>` : ''}
</section>`;
}

/** A one-time key for a form that starts a run: the same form sent twice (a double click, a retry) starts one. */
const formKey = () => crypto.randomBytes(12).toString('base64url');
const FORM_KEY = /^[A-Za-z0-9_-]{16}$/;
const formIdempotency = (kind, parentId, key) => (typeof key === 'string' && FORM_KEY.test(key) ? `${kind}-${parentId}-${key}` : null);

/** The fork dialog: one change, the estimate first, and the task's own allowance in plain words. */
function forkDialog(row, checkpoint, { tiers = [], tools = [], actingAfter = [] } = {}) {
    const again = Array.isArray(actingAfter) ? actingAfter : [];
    const instruction = stepInstruction(row, checkpoint);
    const perTask = Number(row.budget_task) || 0.05;
    return html`<section class="fork-card" aria-labelledby="h-fork">
<h2 id="h-fork">Fork from step ${checkpoint.step}</h2>
<p>A fork is a new task. It starts from this step's checkpoint, with the evidence and plan it already had, and gets its own budget: <b>${usd(perTask)}</b>, the same free allowance as any task. Only this step's saved state is used; your parent task stays as it is.</p>
<form method="post" action="/tasks/${row.id}/fork" class="fork-form">
<input type="hidden" name="step" value="${checkpoint.step}">
<input type="hidden" name="key" value="${formKey()}">
<fieldset class="fork-changes"><legend>One change</legend>
<label class="fork-change"><input type="radio" name="change" value="instruction" checked><span><b>Edit this step's instruction</b><small>The run continues with your wording instead of the one it had.</small></span></label>
<textarea name="instruction" rows="3" maxlength="2000" aria-label="The edited instruction">${instruction}</textarea>
<label class="fork-change"><input type="radio" name="change" value="tier"><span><b>Run on another tier</b><small>${tiers.map((t) => `${FORK_TIER[t] || t} ~${usd(forkEstimate(row, checkpoint, t))}`).join(' · ')}</small></span></label>
<div class="fork-row"><label for="fork-tier">Tier</label><select id="fork-tier" name="tier">${tiers.map((t) => html`<option value="${t}"${t === 'best' ? raw(' selected') : ''}>${FORK_TIER[t] || t} (~${usd(forkEstimate(row, checkpoint, t))})</option>`)}</select></div>
<label class="fork-change"><input type="radio" name="change" value="tool"><span><b>Take one tool off the allowed list</b><small>The fork may use this run's tools at most, never more.</small></span></label>
<div class="fork-row"><label for="fork-tool">Tool</label><select id="fork-tool" name="tool">${tools.map((t) => html`<option value="${t}">${toolLabel(t)}</option>`)}</select></div>
</fieldset>
<p class="fork-estimate"><b>Estimate:</b> about ${usd(forkEstimate(row, checkpoint, 'smart'))} typical for this run, and at most ${usd(perTask)}. The real cost is metered, and shown when it ends.</p>
${again.length ? html`<p class="fork-again"><b>A fork can do these again:</b> ${again.map((name) => `${toolLabel(name)} (${name})`).join(', ')}. They change something in the world; check them yourself after the fork, or take one off the allowed list below.</p>` : ''}
${actingAfter === null ? html`<p class="fork-again"><b>Actor could not read what this run did after this step</b>, so a fork may do some of it again. Check what it changes after the fork.</p>` : ''}
<div class="fork-actions"><button class="sc-btn sc-primary" type="submit">Fork this run</button> <a class="sc-btn" href="/tasks/${row.id}">Cancel</a></div>
</form>
</section>`;
}

/**
 * Pick up a desk run (plan 129): a paused or interrupted desk run, resumed from its last clean saved step or forked from
 * another one, on the placement the person picks. Every typed placement is listed; the ones this run cannot use say
 * why and cannot be picked. A plain form: it works with no script.
 */
const PICKUP_PROBLEM = {
    placement: 'Pick where it runs: one of the places that is not greyed out.',
    step: 'That step is not saved, or it stopped mid-action. Pick another one.',
    'actor.allowance.exhausted': 'You have used today\'s free tasks. They come back at midnight UTC.',
    'actor.budget.day_spent': 'You have used today\'s free allowance. It comes back at midnight UTC.',
    'actor.capacity.spent': 'Actor has used today\'s free capacity across everyone. It resets at midnight UTC.',
};
function pickUpCard(row, { kinds, current, steps, last, problem, again = null }) {
    const key = formKey();
    const why = row.state === 'cancelled' ? 'It was stopped' : 'Actor restarted while it ran';
    const picked = kinds.some((k) => k.ready && k.kind === current) ? current : (kinds.find((k) => k.ready) || {}).kind;
    return html`<section class="fork-card pickup-card" id="pick-up" aria-labelledby="h-pickup">
<h2 id="h-pickup">Pick up this desk run</h2>
${problem ? notice(problem, 'warn') : ''}
${again ? html`<div class="fork-again" role="alert"><p><b>${again.from === 'resume' ? `Resume from step ${again.step}` : `A fork from step ${again.step}`} can do these again:</b> ${again.tools.map((name) => `${toolLabel(name)} (${name})`).join(', ')}. They change something in the world, and the run before may have done them already: check that first.</p>
<form method="post" action="/tasks/${row.id}/pick-up" class="fork-actions"><input type="hidden" name="do" value="${again.from}"><input type="hidden" name="step" value="${again.step}"><input type="hidden" name="placement" value="${again.placement}"><input type="hidden" name="again" value="1"><input type="hidden" name="key" value="${key}"><button class="sc-btn sc-primary" type="submit">Start it anyway</button></form></div>` : ''}
<p>${why} at step ${last}. Resume goes on from there; Fork starts again from the step you pick. Either one is a new task with its own budget, up to <b>${usd(Number(row.budget_task) || 0.05)}</b>. This task stays as it is.</p>
<form method="post" action="/tasks/${row.id}/pick-up" class="fork-form">
<input type="hidden" name="key" value="${key}">
<fieldset class="fork-changes"><legend>Where it runs</legend>
${kinds.map((k) => html`<label class="fork-change${k.ready ? '' : ' is-off'}"><input type="radio" name="placement" value="${k.kind}"${k.kind === picked ? raw(' checked') : ''}${k.ready ? '' : raw(' disabled')}><span><b>${k.label}${k.kind === current ? ' (before)' : ''}</b><small>${k.ready ? k.says : `${k.says} ${k.why}`}</small></span></label>`)}
</fieldset>
<div class="fork-row"><label for="pickup-step">Fork from</label><select id="pickup-step" name="step">${steps.map((st) => html`<option value="${st}"${st === last ? raw(' selected') : ''}>Step ${st}</option>`)}</select></div>
<div class="fork-actions"><button class="sc-btn sc-primary" type="submit" name="do" value="resume">Resume</button><button class="sc-btn" type="submit" name="do" value="fork">Fork</button></div>
</form>
</section>`;
}

/** A link to compare this run with another of the person's. */
function compareLink(row, other) {
    return html`<a class="sc-btn cmp-link" href="/tasks/${row.id}/compare/${other.id}">Compare with ${shortText(other.task, 60)}</a>`;
}

/** The forks of this run and other runs to compare with; nothing when there is nothing to show. */
function relatedRunsBlock(row, { forks = [], others = [] } = {}) {
    const seen = new Set([row.id]);
    const links = [];
    for (const f of forks) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        links.push(html`<li class="rel-row"><a class="rel-what" href="/tasks/${f.id}"><b>Fork from step ${f.fork_of_step}</b><span class="muted small">${shortText(f.task, 70)}</span></a><a class="sc-btn rel-cmp" href="/tasks/${row.id}/compare/${f.id}">Compare</a></li>`);
    }
    for (const o of others) {
        if (seen.has(o.id)) continue;
        seen.add(o.id);
        links.push(html`<li class="rel-row"><a class="rel-what" href="/tasks/${o.id}"><b>${shortText(o.task, 70)}</b></a><a class="sc-btn rel-cmp" href="/tasks/${row.id}/compare/${o.id}">Compare</a></li>`);
    }
    if (!links.length) return '';
    // 11-18: folded to one line ("Compare with another run · 4"), each run's words once and a small Compare.
    return html`<details class="related-runs rel-fold" id="related"><summary><h2 id="h-related">${forks.length ? 'Forks and other runs' : 'Compare with another run'}</h2><span class="muted small">${links.length}</span></summary>
<p class="muted small">The two answers side by side, with their cost, time, steps and the claims that differ.</p>
<ul class="related-list">${links}</ul>
</details>`;
}

/**
 * The compare page (stage V2-9): two runs of the person's, side by side. On a phone the three parts are chips
 * (Answer, Steps, Cost) using the radio + :has() pattern of OpenVibe.Tools (#151), so it stays one screen; a wider
 * screen shows all three. Every panel is server-rendered and works without JavaScript.
 */
function comparePage(rowA, rowB, cmp, { spansA = [], spansB = [] } = {}) {
    // A run handed to the person's machine that Actor did not see end: "Not finished" and where to follow it, never "Done".
    const unfinished = (run) => (run.unfinished ? html`<div class="cmp-unfinished" role="status"><p><b>Not finished.</b> ${handoffs.words(run.handoff)} Actor has stopped following it here.</p><a class="sc-btn" href="${run.handoff.url}" target="_blank" rel="noopener">Follow it on OpenVibe.Codes</a></div>` : '');
    const answer = (run) => html`${unfinished(run)}<div class="cmp-answer prose" data-ov-scroll="overlay">${run.answer ? raw(markdown(run.answer, { headingOffset: 3 })) : html`<p class="muted">No answer: this run ended ${run.state}.</p>`}</div>
${run.claims.length && run.check.reliable ? html`<p class="muted small">${run.claims.length} claim${run.claims.length === 1 ? '' : 's'} checked${run.check.by ? ` by ${modelName(run.check.by)}` : ''} · ${run.check.grounded} grounded</p>` : ''}`;
    const claimLine = (c) => html`<li><span class="cmp-claim">${c.claim}</span> <span class="ev-conf is-${c.confidence || 'unverified'}">${CONF_TEXT[c.confidence] || c.confidence || 'unverified'}</span>${Array.isArray(c.evidence) && c.evidence.length ? html` <span class="muted small">${c.evidence.join(', ')}</span>` : ''}</li>`;
    const diff = cmp.claims;
    const bench = (run) => (run.bench.offered ? html`<a href="/tasks/${run.id}#bench">Offered as a Bench case</a>` : html`<span class="muted">Not offered as a Bench case</span>`);
    return html`<article class="compare" data-a="${rowA.id}" data-b="${rowB.id}">
<header class="cmp-head"><h1>Compare two runs</h1><p class="muted small">Both are yours. Their answers, cost, time, steps and the claims that differ.</p></header>
<div class="cmp-pick" role="radiogroup" aria-label="What to compare">
<input type="radio" name="cmp-pick" id="cmp-answer" checked><label for="cmp-answer">Answer</label>
<input type="radio" name="cmp-pick" id="cmp-steps"><label for="cmp-steps">Steps</label>
<input type="radio" name="cmp-pick" id="cmp-cost"><label for="cmp-cost">Cost</label>
</div>
<div class="cmp-panel cmp-panel-answer">
<div class="cmp-grid">
<section class="cmp-run cmp-a" aria-labelledby="cmp-a-h"><header><h2 id="cmp-a-h"><a href="/tasks/${rowA.id}">Run A</a></h2><p class="muted small">${shortText(rowA.task, 120)}</p></header>${answer(cmp.a)}
${diff.only_a.length || diff.only_b.length || diff.changed.length ? html`<div class="cmp-diff"><h3>Claims that differ</h3>
${diff.only_a.length ? html`<div class="cmp-side"><h4>Only run A</h4><ul>${diff.only_a.map((c) => claimLine(c))}</ul></div>` : ''}
${diff.only_b.length ? html`<div class="cmp-side"><h4>Only run B</h4><ul>${diff.only_b.map((c) => claimLine(c))}</ul></div>` : ''}
${diff.changed.length ? html`<div class="cmp-side"><h4>Both, graded differently</h4><ul>${diff.changed.map((c) => html`<li><span class="cmp-claim">${c.claim}</span> <span class="ev-conf is-${c.a.confidence}">A ${CONF_TEXT[c.a.confidence] || c.a.confidence}</span> <span class="ev-conf is-${c.b.confidence}">B ${CONF_TEXT[c.b.confidence] || c.b.confidence}</span></li>`)}</ul></div>` : ''}
</div>` : html`<p class="muted small cmp-same">The checked claims do not differ.</p>`}
</section>
<section class="cmp-run cmp-b" aria-labelledby="cmp-b-h"><header><h2 id="cmp-b-h"><a href="/tasks/${rowB.id}">Run B</a></h2><p class="muted small">${shortText(rowB.task, 120)}</p></header>${answer(cmp.b)}
${diff.only_a.length || diff.only_b.length || diff.changed.length ? html`<p class="muted small">The claims that differ are listed under run A.</p>` : ''}
</section>
</div>
</div>
<div class="cmp-panel cmp-panel-steps">
<div class="cmp-grid">
<section class="cmp-run cmp-a"><h2>Run A steps</h2>${traceBlock(spansA, rowA.id, 'trace-a')}${!spansA.length ? html`<p class="muted small">No trace was recorded.</p>` : ''}</section>
<section class="cmp-run cmp-b"><h2>Run B steps</h2>${traceBlock(spansB, rowB.id, 'trace-b')}${!spansB.length ? html`<p class="muted small">No trace was recorded.</p>` : ''}</section>
</div>
</div>
<div class="cmp-panel cmp-panel-cost">
<div class="cmp-grid">
${[['a', cmp.a, rowA], ['b', cmp.b, rowB]].map(([side, run, row]) => html`<section class="cmp-run cmp-${side}"><h2>Run ${side.toUpperCase()} cost</h2>
<table class="cmp-cost"><tbody>
<tr><th>Cost</th><td>${usd(run.cost_usd)} of ${usd(Number(row.budget_task) || 0)}</td></tr>
<tr><th>Time</th><td>${msText(run.time_ms)}</td></tr>
<tr><th>Steps</th><td>${run.turns} model turn${run.turns === 1 ? '' : 's'} · ${run.tool_calls} tool call${run.tool_calls === 1 ? '' : 's'}</td></tr>
<tr><th>State</th><td>${run.unfinished ? 'Not finished' : (TASK_STATE_WORD[run.state] || run.state)}</td></tr>
<tr><th>Bench</th><td>${bench(run)}</td></tr>
</tbody></table></section>`)}
</div>
</div>
<p class="cmp-foot muted small">Run A started ${time(rowA.created_at)} · Run B started ${time(rowB.created_at)}</p>
</article>`;
}


function createPageRoutes(ctx) {
    const { config, s, engine, sharing } = ctx;
    // Durable runs (stage V2-9): the sealed checkpoints are the engine's, read here only for their step metadata.
    const checkpoints = ctx.checkpoints || null;
    const checkpointsOn = Boolean(checkpoints && checkpoints.enabled);
    const r = asyncRouter();
    const PUBLIC_CACHE = cache.htmlHeaders({ maxAge: 300 });
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });
    // A task that is not there, or not theirs (12-09, the error-page walk, UI note #357: a bare heading and a line, and for
    // a signed-in person no way on at all): the network's not-found card. A stranger's task and no task answer the same.
    const taskGone = (req, res, extra = {}) => {
        const body = raw(kit.gone({ title: 'Task not found', text: signedIn(req) ? 'There is no task here that belongs to you. It may have been deleted, or the link is for another account.' : 'Sign in to see your task. Tasks are private to the person who gave them.',
            actions: signedIn(req) ? [{ href: '/tasks', label: 'Your tasks' }, { href: '/', label: 'Give Actor a task' }] : [{ href: `/auth/login?next=${encodeURIComponent(req.originalUrl)}`, label: 'Sign in' }, { href: '/', label: 'Actor home' }] }));
        return page(req, res, { title: 'Task not found', styles: [showcase.STYLESHEET, 'kit.css'], body, ...extra }, 404);
    };
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const requesterOf = (req) => `user:${req.viewer.subject}`;
    /** The one Share sheet's button: its owner gets the audience part too; a reader gets Send it only. */
    const shareButton = (row, owner) => {
        const title = String(row.task || 'An agent run').split('\n')[0].slice(0, 90);
        return owner
            ? html`<button type="button" class="sc-btn" data-ov-share-sheet data-kind="run" data-id="${row.id}" data-title="${title}">Share</button>`
            : html`<button type="button" class="sc-btn" data-ov-share-sheet data-title="${title}">Share</button>`;
    };
    /** Specific people, and this reader is not on the list: the audience, never the task or an answer. */
    const sharedGate = (req, res, id) => {
        const signedInAs = signedIn(req) ? (req.viewer.username || '') : '';
        const signInUrl = `/auth/login?next=${encodeURIComponent(req.originalUrl)}`;
        return page(req, res, {
            title: 'Shared with specific people', styles: [showcase.STYLESHEET, 'ov-share.css'], sharedScripts: ['ov-share.js'],
            // The gate draws itself from this markup (openvibe-shared 4.123.0's [data-ov-share-gate]): no inline
            // script, so a strict CSP needs nothing, and every value is escaped like any other attribute.
            body: html`<div class="wrap"><div id="share-gate" data-ov-share-gate data-kind="run" data-id="${String(id)}" data-signed-in-as="${signedInAs}" data-sign-in-url="${signInUrl}"><h1>This run is shared with specific people</h1>
<p>Sign in with the OpenVibe account it was shared with, or ask its owner for access.</p></div></div>`,
        }, 404);
    };
    const tier = config.allowance;

    // ── The task box ─────────────────────────────────────────
    function taskForm(viewer, { text = '', mode = 'balanced', problem = null, today = null } = {}) {
        // What a chosen template needs (a robot, a computer, a desk, private mode) is said where it is about to run.
        const needs = NEEDS.has(text) ? html`<p class="hm-needs">${NEEDS.get(text)}</p>` : '';
        if (!(viewer.kind === 'user' && viewer.subject)) {
            // A template picked while signed out waits in the box and comes back after sign-in.
            const next = text ? `/?${new URLSearchParams({ task: text, mode })}` : '/#task';
            return html`<div class="task-box task-box-guest">
${text ? html`<p class="task-box-lead">Your task, ready to run once you sign in:</p><blockquote class="hm-chosen">${text}</blockquote>${needs}`
        : html`<p class="task-box-lead">Sign in with your OpenVibe account and ask in plain words. Not sure what to ask? Start from one of the tasks below.</p>`}
<div class="task-actions"><a class="sc-btn sc-primary" href="/auth/login?next=${encodeURIComponent(next)}">${text ? 'Sign in to run it' : 'Sign in to start'}</a><span class="muted small">Free: ${tier.tasksPerDay} tasks a day, no card.</span></div></div>`;
        }
        // One box (the owner, 2026-11-19, "Improve, Redesign" over five mode cards that filled a phone): the task, the
        // mode as one row of pills with the chosen one's meaning under it, and Run beside them. Plain radios underneath,
        // so it works without a script; js/tasks.js only grows the box as you type.
        return html`<form class="task-box" method="post" action="/tasks" data-task-box>
${problem ? notice(problem, 'warn') : ''}
<label class="task-label" for="task">New task</label>
<textarea id="task" name="task" rows="3" maxlength="20000" required placeholder="Tell Actor what to do, in plain words: find, compare, write, watch, code…">${text}</textarea>${needs}
<div class="task-bar">
<fieldset class="modes"><legend class="sr-only">Mode</legend>
${MODES.map((m) => html`<label class="mode" title="${MODE_TEXT[m]}"><input type="radio" name="mode" value="${m}"${m === mode ? raw(' checked') : ''}><span>${MODE_LABEL[m]}</span></label>`)}
</fieldset>
<button class="sc-btn sc-primary task-run" type="submit">Run</button>
</div>
<p class="mode-say">${MODES.map((m) => html`<span data-mode="${m}">${MODE_TEXT[m]}</span>`)}</p>
<p class="task-allowance muted small">Up to ${usd(tier.perTaskUsd)} a task on the free tier, the real cost shown to a fraction of a cent.</p>
</form>`;
    }

    // ── Home ─────────────────────────────────────────────────
    // The OpenVibe.Tools tools the runtime can call (the adapters' own cached catalog), waited for at most a second.
    async function callableTools() {
        const ov = ctx.adapters && ctx.adapters.tools;
        if (!ov || typeof ov.tools !== 'function') return [];
        const list = await Promise.race([ov.tools().catch(() => []), new Promise((resolve) => setTimeout(() => resolve([]), 1000).unref())]);
        return (Array.isArray(list) ? list : []).filter((t) => t && t.id && t.name);
    }

    // The front page is a taste and a door, not the manual (owner 2026-10-28: "act more like an app, not a huge long web
    // page"): the hero with one sample decision, the numbers as one strip, the task box with tasks to start from as a
    // rail, the agents as rows, and the parts read once (how routing works, the comparison, what works today, the tools,
    // the API) as folds. Everything stays on the page, so search engines, the Markdown twin and find-in-page still see it.
    async function homePage({ viewer = { kind: 'anonymous' }, query = {}, form = {} } = {}) {
        const agents = catalog.list(config);
        const tools = await callableTools();
        const signed = viewer.kind === 'user' && viewer.subject;
        // What is left of today's free allowance, where the person is about to start a run.
        const today = signed ? await store.spendToday(s, `user:${viewer.subject}`) : null;
        // A template link (/?task=…&mode=…#task) fills the task box; the page itself stays the canonical /.
        if (!form.text && typeof query.task === 'string') form = { text: query.task.slice(0, 2000), mode: MODES.includes(query.mode) ? query.mode : 'balanced' };
        // Real numbers (the owner, 2026-11-01: "are you sure this number is correct?"): the agents Actor can pick from
        // right now, and the tasks running this minute (zero is left out of the strip, so an idle Actor claims nothing).
        const ready = agents.filter((a) => a.available).length;
        const st = engine && typeof engine.status === 'function' ? engine.status() : null;
        const running = st ? (Number(st.running) || 0) + (Number(st.waiting) || 0) : 0;
        const faq = faqItems(agents);
        // Actor v3 (the owner, 2026-11-09): your own AI that works for you, on your behalf, while you watch.
        const hero = showcase.hero({
            // Plan §AB.15 (the owner, 11-14: "openvibe.actor is our agent's … website … a more cohesive product"): Actor is
            // where your agents live: make one, share it, install others, each doing only what you allow.
            eyebrow: 'OpenVibe.Actor · your agents',
            title: 'Your agents.', accent: 'They work for you while you watch.',
            lede: 'Tell it what you want: find you work, earn from a gig, grow your channel, brief you every morning, build something. It works on a screen you can watch from any OpenVibe page, uses your own accounts, asks before it spends, posts or applies, and runs on the model you pick.',
            actions: signed ? [{ label: 'Give it a job', href: '#task', primary: true }, { label: 'Your Actor', href: '/chat' }] : [{ label: 'Sign in to start your Actor', href: '/auth/login?next=%2F', primary: true }, { label: 'What it can do', href: '#templates' }],
            note: `Open source (AGPL-3.0). Free: ${tier.tasksPerDay} tasks a day and ${usd(tier.perDayUsd)} of model use, no card.`,
            aside: { html: String(nowCard()) },
        });
        // One strip of numbers (it scrolls sideways on a phone instead of stacking four tiles); zero is left out.
        const stats = kit.stats([
            [running, running === 1 ? 'job running now' : 'jobs running now', '/tasks'],
            [ready, ready === 1 ? 'model to run on' : 'models to run on', '#agents'],
            [tools.length, 'tools it can run', '#tools'],
            [tier.tasksPerDay, 'free jobs a day', '#faq'],
        ], { label: 'OpenVibe.Actor in numbers' });
        // Tasks to start from: one card each, the kind as its badge and a non-default mode in its corner.
        const starts = kit.rail({
            id: 'templates', title: 'What it can do for you',
            items: TEMPLATES.flatMap((g) => g.items.map((t) => kit.card({ href: templateHref(t), title: t.title, type: g.type, ratio: '3/1', badge: g.badge, corner: t.mode && MODE_LABEL[t.mode] !== g.badge ? MODE_LABEL[t.mode] : '', peek: t.text, share: false }))),
        });
        // Signed out and nothing chosen yet, the hero's Sign in is the door: the box would only repeat it.
        const box = signed || form.text ? taskForm(viewer, { ...form, today })
            : html`<p class="sc-lede"><a href="/auth/login?next=%2F%23task">Sign in</a> with your OpenVibe account and ask in plain words, or pick a task below: it waits in the box while you sign in.</p>`;
        // A part read once folds (kit.fold). Its anchor sits inside the fold, so a link to it (#tools, #api) opens it.
        const fold = ({ id, body, ...o }) => raw(kit.fold({ ...o, body: `<div id="${id}">${body}</div>` }));
        const status = [
            ['The task router: modes, budgets, the explanation, live progress, cancel', 'Live.'],
            ['OpenVibe runtime acting through OpenVibe.Search and OpenVibe.Tools', 'Live.'],
            ['OpenAI\'s web agent as one of the routed agents', 'Live.'],
            ['Private mode on an open model on OpenVibe\'s server', 'Live: short answers that never leave OpenVibe; tasks that need search or tools go to the other agents.'],
            ['A second-family check on every answer, and hand-off on failure', 'Live.'],
            [html`The API (<a href="/docs">docs</a>): tasks, the live stream, <a href="/docs#webhooks">signed webhooks</a>, the agents and a dry-run router`, 'Live, for people and for apps with actor.task.* grants from OpenVibe.Services.'],
            [html`Tasks a watch hands over when its condition fires (<a href="https://openvibe.watch">OpenVibe.Watch</a>)`, 'Live: the task is yours, with your allowance; Watch sees only the tasks it started.'],
            [html`Your own agents (<a href="/me/agents">Your agents</a>): instructions, memory you can read and edit, a schedule (hourly, daily or weekly), a budget per run and a daily cap`, 'Live.'],
            [html`Your own robots on <a href="https://openvibe.bot">OpenVibe.Bot</a>: see them and drive the ones you opened to your agent, through Bot's limits`, 'Live: turn on "Let my OpenVibe.Actor agent drive this robot" on the robot\'s panel.'],
            [html`Coding tasks on your own machine, through <a href="https://openvibe.codes/run">OpenVibe.Codes</a>: name the repository and what to change, and get the summary, the files and the patch`, html`Live: add the machine on <a href="https://openvibe.link/machines">openvibe.link/machines</a> and start one task on openvibe.codes/run first. The model use is on your machine's own keys.`],
            [html`Your own computers, through <a href="https://openvibe.bot/docs/computers">OpenVibe.Bot</a>: list and read files, run programs and write files there, as you, at the level you set on the computer`, html`Live: install OpenVibe Link with <code>--computer ask</code> and turn on "Let my agent use this computer" on <a href="https://openvibe.link/machines">openvibe.link/machines</a>. At <code>ask</code>, you approve each run or write on the computer.`],
            [html`<a href="/chat">The chat</a>: what runs now in a "Now" strip, your conversations, your agents, and one composer to tell them what to do next`, 'Live, for signed-in people.'],
            [html`Ask in chat: write <code>@actor</code> and your question in OpenVibe's global chat or your own channel, and the answer comes back in the room`, 'Live: public tools only (never your computers, robots or code), 5 an hour, on your free tier.'],
            [html`Run your own: Actor on your server with your own model (<a href="https://github.com/OpenVibers/OpenVibe.Actor/blob/main/docs/self-host.md">how</a>), signed in with your password, data on your disk`, 'Live: Docker or plain Node, Ollama or any OpenAI-compatible model.'],
        ];
        // The rest of OpenVibe as a launcher (four icons in a row on a phone), with the referral tag showcase.network adds.
        const related = (showcase.RELATED.actor || []).map(([to, what, href]) => ({ icon: `ov:${to}`, name: to.charAt(0).toUpperCase() + to.slice(1), text: what, href: `${href}?ov_from=actor` }));
        return {
            agent: true, index: true, cache: signed && !query.task ? null : query.task ? cache.htmlHeaders({ private: true }) : PUBLIC_CACHE,
            jsonLd: [...homeJsonLd(config),
                seo.jsonLd.itemList('Agents OpenVibe.Actor routes tasks to', agents.map((a) => ({ name: a.name, url: `${config.baseUrl}/agents#${a.id}`, description: (catalog.byId(a.id) || {}).blurb }))),
                seo.jsonLd.faq(faq.map(([q, a]) => ({ q, a })))],
            // kit.css: the numbers, rows, badges and folds; room.css: the cards and the rail. No kit-web.js: no card has a
            // menu, and from 760 px the rail wraps instead of scrolling, so it needs no arrow buttons.
            styles: [showcase.STYLESHEET, 'kit.css', 'room.css'],
            css: ['css/home.css'],
            body: html`${raw(hero)}
<div class="hm-stats-sec">${raw(stats)}</div>
<section class="sc-sec hm-task" id="task" aria-labelledby="h-task"><h2 id="h-task">Give it a job</h2>
${box}
${raw(starts)}</section>
${raw(showcase.features({ id: 'yours', title: 'One agent system', lede: 'Your agents: make one, share it, install others. Each does only what you allow. Actor, in the menu on every OpenVibe site, is your first agent: call it what you like.', items: [
                { icon: 'ov:wand', title: 'Make one', text: 'Say what it is for in plain words. It gets instructions, a memory you can read and edit, a schedule and a budget.', href: '/me/agents' },
                { icon: 'ov:share', title: 'Share it', text: 'Publish an agent you made so other people can install it as it is, or remix it into their own.', href: '/me/agents' },
                { icon: 'ov:download', title: 'Install others', text: 'Add an agent or a skill someone shared. It starts with nothing and asks for each thing it needs.', href: '/skills' },
                { icon: 'ov:shield', title: 'What each may do', text: 'Every agent has its own list: the tools, accounts, computers and money it may use. Anything else waits for your yes.', href: '/me/agents' },
            ] }))}
${raw(showcase.features({ id: 'watch', title: 'Watch it work, from anywhere', lede: 'It is your AI, doing things on your behalf, so you can always see what it is doing.', items: [
                { icon: 'ov:eye', title: 'Its screen, live', text: 'When it works on a computer, watch its screen from the Dock on any OpenVibe page, or on your phone.' },
                { icon: 'ov:steps', title: 'What it is doing, in plain words', text: 'Away from a screen: the step it is on, what it read, what it did last and what it will do next.' },
                { icon: 'ov:hand', title: 'Take over any time', text: 'Tap to take the mouse, then hand it back. Signing in? It hands you its screen and you type your own password.' },
                { icon: 'ov:bell', title: 'It asks before it acts', text: 'Spending money, posting, applying or messaging someone waits for your yes, on any OpenVibe page or your phone.' },
            ] }))}
${raw(showcase.features({ id: 'brains', title: 'The model is your call', lede: 'Pick what it thinks with for each job, and change it any time.', items: [
                { icon: 'ov:wand', title: 'OpenVibe\'s models', text: 'Any model on OpenVibe.Exchange, at cost: open models, GPT, Claude, Gemini and more. You pick, or Auto does.' },
                { icon: 'ov:key', title: 'Your own keys, no fee', text: 'Claude, OpenAI, DeepSeek or Gemini on your own account: OpenVibe adds nothing.' },
                { icon: 'ov:terminal', title: 'Your Codex or Claude Code plan', text: 'Coding jobs run through OpenVibe.Codes on the plan you already pay for.' },
                { icon: 'ov:computer', title: 'On your own computer', text: 'With OpenVibe Link it can work on your machine, with your models, from your own internet address.' },
            ] }))}
${raw(showcase.compare({ id: 'compare', title: 'Yours, not theirs', lede: 'The big personal agents of 2026 each lock you to one company\'s model and cloud.', columns: ['OpenVibe.Actor', 'Grok Bot', 'OpenAI Dots', 'Meta Muse'], rows: [
                { label: 'Pick any model, including your own', values: [true, false, false, false] },
                { label: 'Works on your own computer, free', values: [true, false, false, true] },
                { label: 'Open source', values: [true, false, false, false] },
                { label: 'Free to start', values: [true, false, false, true] },
            ] }))}
<p class="hm-compare-src">Grok Bot runs xAI's models on its own cloud computer, Dots runs GPT-6 Astra inside ChatGPT's paid plans, and Muse runs Meta's model on Meta's machine or its desktop app, with a free tier (as reported in September and October 2026).</p>
${raw(foldBlock({
        id: 'agents',
        head: '<h2 id="h-agents">What it runs on today</h2>',
        html: String(html`<section class="sc-sec" id="agents" aria-labelledby="h-agents">
<p class="sc-lede">The models and engines it can use right now, what each charges and whether it is working. <a href="/agents">Details for each</a>.</p>
${raw(kit.list(agents.map((a) => kit.row({ href: `/agents#${a.id}`, title: a.name, badge: a.available ? kit.badge('working', 'ok') : kit.badge('not here yet'), sub: `${priceText(a.rate_card)}${a.model ? ` · ${a.model}` : ''}` }))))}</section>`),
    }))}
${raw(foldBlock({
        id: 'how',
        head: '<h2 id="h-how">How it works</h2>',
        html: String(html`<section class="sc-sec hm-more" aria-labelledby="h-how">
${fold({ id: 'status', title: 'What works today', meta: `${status.length} pieces, all live`, body: String(table(['Piece', 'State'], status)) })}
${tools.length ? fold({ id: 'tools', title: 'Tools it can run', meta: `${tools.length} from OpenVibe.Tools`, body: String(html`<p class="muted">For exact answers, OpenVibe's own agent runs these ${tools.length} OpenVibe.Tools tools itself instead of guessing: the same public tools anyone can use on openvibe.tools.</p>
<ul class="hm-chips hm-tools">${tools.map((t) => html`<li>${/^https:\/\//.test(t.docs || '') ? html`<a href="${t.docs}">${t.name}</a>` : t.name}</li>`)}</ul>`) }) : ''}
${fold({ id: 'api', title: 'Hand it tasks from your own code', meta: 'curl, JavaScript', body: showcase.code({
                lede: 'Every task, its live stream and its webhooks are an API, and the router answers a dry run with no account at all. Apps get actor.task.* grants on OpenVibe.Services.',
                samples: [
                    { label: 'Which agent, what cost (curl, no token)', lang: 'sh', code: `curl -X POST ${config.baseUrl}/api/v1/route \\\n  -H 'Content-Type: application/json' \\\n  -d '{"task": "Is the certificate of example.com valid?",\n       "mode": "cheapest"}'` },
                    { label: 'JavaScript (openvibe-sdk)', lang: 'js', code: "import { createClient } from 'openvibe-sdk/core';\nimport { createActorClient } from 'openvibe-sdk/actor';\n\nconst actor = createActorClient(\n    createClient({ credentials: 'include' }));\nconst task = await actor.tasks.create({\n    task: 'Summarize the latest Node.js release',\n});\nfor await (const e of actor.tasks.events(task.id)) {\n    console.log(e.event, e.data);\n}" },
                ],
            }) + String(html`<p class="hm-api-more"><a class="sc-btn sc-primary" href="/docs">Read the API</a></p>`) })}
</section>`),
    }))}
${raw(foldBlock({
        id: 'faq',
        bare: true,
        head: '<h2>Questions</h2>',
        html: showcase.faq({ id: 'faq', items: faq }),
    }))}
<div class="hm-net">${raw(showcase.apps({ id: 'network', title: 'Part of OpenVibe', lede: 'One account across every OpenVibe site. Related places to go next:', items: related }))}</div>`,
        };
    }

    /** Render the home page through the route's own response shape (the POST failure path reuses it). */
    async function home(req, res, { status = 200, form = {} } = {}) {
        return page(req, res, await homePage({ viewer: req.viewer, query: req.query, form }), status);
    }

    /** Questions people ask first, answered from the running config and the catalog. */
    function faqItems(agents) {
        const names = agents.filter((a) => a.available).map((a) => a.name);
        const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
        return [
            ['What does OpenVibe.Actor do?', 'It is your own AI that does things for you: finds work and drafts applications, writes and prices a gig, finds places to post about your channel, briefs you in the morning, watches for a deal, builds a page. You watch it work, it asks before anything that spends, posts or sends, and you get the result with its sources and what it cost.'],
            ['Will it make me money?', 'It does the legwork that earning takes: finding jobs and tailoring applications, a gig that is priced from the market, listings for what you sell. You send, publish and get paid yourself, and every job shows what it cost, so you can see whether it pays.'],
            ['Does it act as me?', 'Yes, on your behalf and while you can watch. It uses your own accounts: when a site needs a sign-in it hands you its screen and you type your own password, so it never sees it, and it stays signed in. With OpenVibe Link on your computer it also works from your own internet address.'],
            ['What does it cost?', `The free tier gives ${tier.tasksPerDay} jobs a day and ${usd(tier.perDayUsd)} of model use, with no card. Every job shows its real cost, and what is left of today's allowance is beside the box. Your own model keys cost you nothing extra.`],
            list ? ['Which models does it use?', `${list} are ready now. You can bring your own Claude, OpenAI, DeepSeek or Gemini keys, or your Codex or Claude Code plan for coding jobs.`] : null,
            ['Is the answer checked?', 'Yes. A second model reads every answer before you see it, from another model family where one is available.'],
            ['Can it use my computer?', 'Only if you turn it on. Install OpenVibe Link and allow your Actor on that computer; at the ask level, each program it runs or file it writes waits for your yes.'],
            ['Can I run it myself?', 'Yes. Actor is open source under the AGPL-3.0 and runs on your own server with Docker or plain Node and your own model, such as Ollama or any OpenAI-compatible one.'],
            ['Can my app use it?', 'Yes. Apps get actor.task.* grants on OpenVibe.Services and use the same API: create a task, follow its live stream, and receive signed webhooks when it ends.'],
        ].filter(Boolean);
    }

    /** Beside the hero: what watching your Actor looks like, marked as an example. */
    function nowCard() {
        return html`<div class="hm-now" aria-label="An example of an Actor at work">
<p class="hm-now-k">Example · Find me work</p>
<p class="hm-now-step"><span class="hm-now-dot" aria-hidden="true"></span> Tailoring a cover letter for a remote junior video editor job</p>
<ol class="hm-now-done"><li>Read 14 new posts on OpenVibe.Work and two job boards</li><li>Kept 4 that match your CV and your pay floor</li></ol>
<div class="hm-now-ask"><b>It asks you</b><span>Send this application?</span><span class="hm-now-btns"><span class="hm-now-btn is-yes">Send</span><span class="hm-now-btn">Change it</span></span></div>
<p class="hm-now-meta">Model: Auto, through OpenVibe.Exchange · today $0.21 of your $2 cap</p>
</div>`;
    }

    function routerCard(agents) {
        const shown = agents.filter((a) => a.id !== 'codes');
        return html`<figure class="router-card" aria-label="How Actor picked an agent for a sample task">
<figcaption><span class="muted small">Sample task · Balanced</span><b>“Find the best standing desk under $500, and where it is cheapest today.”</b></figcaption>
<ol>${shown.map((a, i) => html`<li class="${i === 0 ? 'pick' : ''}"><span class="rc-name">${a.name}</span><span class="rc-cost">~${usd(catalog.typicalCost(a.id, config))}</span><span class="rc-why">${i === 0 ? 'searches and reads the shops; cheapest that can' : a.can.includes('task:lookup') ? 'can do it, costs more' : 'cannot run lookups'}</span></li>`)}</ol>
<p class="rc-foot">Checked by a second model before you see it.</p></figure>`;
    }

    r.get('/', (req, res) => home(req, res));

    // ── Create from the form (POST /tasks) ───────────────────
    r.post('/tasks', require('express').urlencoded({ extended: false, limit: '64kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req)) return res.redirect(303, '/auth/login?next=%2F');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A task must be sent from openvibe.actor itself.');
        const text = String((req.body && req.body.task) || '').slice(0, 20000);
        const mode = MODES.includes(req.body && req.body.mode) ? req.body.mode : 'balanced';
        // The task page's Try again names the stopped task: it is tried again once (tasks/again.js), so a second press, or
        // the form sent again after a timeout, opens the first new task instead of starting and charging another.
        const requester = requesterOf(req);
        const again = await retries.namedAgain(s, requester, req.body && req.body.again, text);
        const tried = again ? await retries.firstRetry(s, requester, again.id) : null;
        if (tried) return res.redirect(303, `/chat/${tried.id}`);
        const out = await createTask({ s, config, engine, principal: { requester, project: null }, body: { task: text, mode, ...(again ? { idempotency_key: again.key } : {}) } });
        if (again && (out.status === 200 || out.code === 'actor.idempotency.conflict')) {
            const first = await retries.firstRetry(s, requester, again.id);
            if (first) return res.redirect(303, `/chat/${first.id}`);
        }
        if (out.code) return home(req, res, { status: out.status === 503 || out.status === 429 ? out.status : 422, form: { text, mode, problem: out.detail } });
        return res.redirect(303, `/chat/${out.task.id}`);
    });

    // A follow-up (Actor v2, stage V2-5b): a new task of the same person's that continues an answered one, with its
    // question and answer in mind (store.followContext). Only from the person's own page on Actor, in the parent's mode,
    // inside the same allowance as any task.
    const FOLLOW_ERROR = {
        'actor.allowance.exhausted': 'You have used today\'s free tasks. They come back at midnight UTC.',
        'actor.budget.day_spent': 'You have used today\'s free allowance. It comes back at midnight UTC. Add your own model key at /chat/model, and Actor runs on it without charging the allowance.',
        'actor.capacity.spent': 'Actor has used today\'s free capacity across everyone. It resets at midnight UTC.',
    };
    r.post('/tasks/:id/follow-up', require('express').urlencoded({ extended: false, limit: '64kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A follow-up must be sent from openvibe.actor itself.');
        const parent = await store.getTask(s, req.params.id);
        if (!parent || parent.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        if (parent.state !== 'succeeded') return res.redirect(303, `/tasks/${parent.id}`);
        const text = String((req.body && req.body.task) || '').trim().slice(0, 20000);
        if (!text) return res.redirect(303, `/tasks/${parent.id}#follow-up`);
        const out = await createTask({ s, config, engine, principal: { requester: requesterOf(req), project: null }, body: { task: text, mode: parent.mode }, parentId: parent.id });
        if (out.code) return res.redirect(303, `/tasks/${parent.id}?follow=${encodeURIComponent(out.code)}#follow-up`);
        return res.redirect(303, `/chat/${out.task.id}#t-${out.task.id}`);
    });

    // ── Durable runs (stage V2-9): fork from a saved step, and compare two runs ──────
    // Both are owner-only; a stranger gets the same 404 as a task that does not exist. The fork form is a plain POST
    // from this origin, with the estimate shown before anything spends.
    const FORK_TIERS = ['fast', 'smart', 'best'];
    const finished = (row) => row && !store.OPEN.includes(row.state) && row.state !== 'needs_you';
    const idem = (key) => (key ? { idempotency_key: key } : {});
    const acting = (checkpoint) => Array.isArray(checkpoint && checkpoint.state && checkpoint.state.acting) && checkpoint.state.acting.length > 0;

    /**
     * The acting tools a run continued from this saved step can do again: the ones the task used after it, and an
     * action that was still running when it stopped (on its newest saved step), which may or may not have happened.
     * Shared by the fork dialog and the pick-up card. A saved step that cannot be read throws: never "nothing".
     */
    async function actingAfterStep(taskId, checkpoint) {
        const latest = await checkpoints.last(taskId);
        if (!latest || !checkpoint || Number(latest.step) <= Number(checkpoint.step)) return [];
        const before = Array.isArray(checkpoint.state && checkpoint.state.ledger) ? checkpoint.state.ledger.length : 0;
        const done = latest.state && Array.isArray(latest.state.ledger)
            ? latest.state.ledger.slice(before).map((e) => e && e.tool).filter(Boolean)
                .filter((name) => { const tool = ctx.registry && ctx.registry.get ? ctx.registry.get(name) : null; return Boolean(tool && tool.acts === true); })
            : [];
        const running = acting(latest) ? latest.state.acting.map((a) => a && a.tool).filter(Boolean) : [];
        return [...new Set([...done, ...running])];
    }
    const availableTiers = () => FORK_TIERS.filter((tier) => {
        try { return ctx.models && ctx.models.resolve(tier).available; } catch { return false; }
    });
    const forkTools = (checkpoint) => {
        const names = checkpoint && checkpoint.state && Array.isArray(checkpoint.state.allow) ? checkpoint.state.allow
            : (checkpoint && checkpoint.state && Array.isArray(checkpoint.state.tools) ? checkpoint.state.tools : []);
        // A code-mode run (plan §AD.26) keeps its reads behind tools_code, off the allow-list: they are its tools too,
        // so the person can take one of them off (the resume offers the script at most these, without that one).
        const reads = checkpoint && checkpoint.state && Array.isArray(checkpoint.state.codeReads) ? checkpoint.state.codeReads : [];
        return [...new Set(names.concat(reads))].filter((n) => n !== 'delegate' && n !== 'fork' && n !== 'resume' && (!ctx.registry || ctx.registry.has(n))).sort();
    };
    const forkProblem = (code) => ({
        'actor.allowance.exhausted': 'You have used today\'s free tasks. They come back at midnight UTC.',
        'actor.budget.day_spent': 'You have used today\'s free allowance. It comes back at midnight UTC. Add your own model key at /chat/model, and Actor runs on it without charging the allowance.',
        'actor.capacity.spent': 'Actor has used today\'s free capacity across everyone. It resets at midnight UTC.',
        acting: 'That step was stopped mid-action, so it cannot be forked. Pick an earlier saved step.',
        'actor.skill.not_runnable': 'This run\'s skill is not offered any more as it was when the run started, so a fork of it cannot start. Start it again from Skills.',
        'actor.skill.unavailable': 'The skills catalogue could not be read, so a fork of this skill run cannot start right now. Try again in a moment.',
    }[code] || 'That fork could not start. Try again in a moment.');

    r.get('/tasks/:id/fork', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req)) return taskGone(req, res);
        if (!finished(row)) return res.redirect(303, `/tasks/${row.id}`);
        if (!checkpointsOn) return page(req, res, { title: 'Fork from here', body: html`<h1>Fork from here</h1><p>Forking needs checkpoints, and this Actor does not have <code>ACTOR_CHECKPOINT_KEY</code> set.</p><p><a class="sc-btn" href="/tasks/${row.id}">Back to the task</a></p>` }, 404);
        const step = Number(req.query.step);
        if (!Number.isInteger(step) || step < 0) return res.redirect(303, `/tasks/${row.id}#steps`);
        const checkpoint = await checkpoints.at(row.id, step).catch(() => null);
        if (!checkpoint) return page(req, res, { title: 'That step is not saved', body: html`<h1>That step is not saved</h1><p>That step is no longer saved (the last 50 are kept), so it cannot be forked. Pick another saved step on <a href="/tasks/${row.id}#steps">the task</a>.</p>` }, 404);
        if (Array.isArray(checkpoint.state && checkpoint.state.acting) && checkpoint.state.acting.length) {
            return page(req, res, { title: 'That step stopped mid-action', body: html`<h1>That step stopped mid-action</h1><p>Actor was interrupted while an action was running at this step, so a fork from it could not tell whether the action happened. Pick an earlier saved step on <a href="/tasks/${row.id}#steps">the task</a>.</p>` }, 404);
        }
        // The acting tools used after this step: a fork replays them, and the person must see that before confirming.
        // null: what came after could not be read, and the dialog says so rather than show nothing.
        const actingAfter = await actingAfterStep(row.id, checkpoint).catch(() => null);
        const tiers = availableTiers();
        const tools = forkTools(checkpoint);
        const problem = typeof req.query.error === 'string' ? forkProblem(req.query.error) : null;
        return page(req, res, {
            title: `Fork from step ${step}`,
            crumbs: [{ label: 'Your tasks', href: '/tasks' }, { label: 'Task', href: `/tasks/${row.id}` }, { label: 'Fork' }],
            styles: [showcase.STYLESHEET],
            css: ['css/task.css', 'css/skill-draft.css'],
            noReferrer: true,
            body: html`${problem ? notice(problem, 'warn') : ''}${forkDialog(row, checkpoint, { tiers, tools, actingAfter })}`,
        });
    });

    r.post('/tasks/:id/fork', require('express').urlencoded({ extended: false, limit: '64kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A fork must be sent from openvibe.actor itself.');
        const parent = await store.getTask(s, req.params.id);
        if (!parent || parent.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        if (!finished(parent) || !checkpointsOn) return res.redirect(303, `/tasks/${parent.id}`);
        const step = Number((req.body && req.body.step));
        const checkpoint = Number.isInteger(step) ? await checkpoints.at(parent.id, step).catch(() => null) : null;
        if (!checkpoint) return res.redirect(303, `/tasks/${parent.id}?fork=gone#steps`);
        if (Array.isArray(checkpoint.state && checkpoint.state.acting) && checkpoint.state.acting.length) {
            return res.redirect(303, `/tasks/${parent.id}/fork?step=${step}&error=acting`);
        }
        const change = String((req.body && req.body.change) || 'instruction');
        let forkChange = null;
        let mode = parent.mode;
        if (change === 'instruction') {
            const text = String((req.body && req.body.instruction) || '').trim().slice(0, 2000);
            if (!text) return res.redirect(303, `/tasks/${parent.id}/fork?step=${step}&error=instruction`);
            forkChange = { kind: 'instruction', instruction: text };
        } else if (change === 'tier') {
            const tier = String((req.body && req.body.tier) || '');
            if (!availableTiers().includes(tier)) return res.redirect(303, `/tasks/${parent.id}/fork?step=${step}&error=tier`);
            forkChange = { kind: 'tier', tier };
            // A stronger tier makes this a "best" run, with its longer clock and its sub-agents. A weaker one keeps the
            // parent's mode, so its other limits do not change by surprise.
            if (tier === 'best') mode = 'best';
        } else if (change === 'tool') {
            const tool = String((req.body && req.body.tool) || '');
            if (!forkTools(checkpoint).includes(tool)) return res.redirect(303, `/tasks/${parent.id}/fork?step=${step}&error=tool`);
            forkChange = { kind: 'tool', tool };
        } else {
            return res.redirect(303, `/tasks/${parent.id}/fork?step=${step}&error=change`);
        }
        const out = await createTask({
            s, config, engine,
            principal: { requester: requesterOf(req), project: null },
            body: { task: parent.task, mode, ...idem(formIdempotency('fork', parent.id, req.body && req.body.key)) },
            parentId: parent.id, forkOfStep: step, forkChange,
        });
        if (out.code) return res.redirect(303, `/tasks/${parent.id}/fork?step=${step}&error=${encodeURIComponent(out.code)}`);
        return res.redirect(303, `/tasks/${out.task.id}`);
    });

    // Pick up a desk run (plan 129), behind ACTOR_DESK_PICKUP and checkpoints. Owner-only, same-origin; a paused
    // (stopped) or interrupted task that started a desk. Resume is the newest saved step that did not stop mid-action.
    // A saved step that cannot be read throws (the caller refuses): it is never skipped for an older one.
    const pickupOn = Boolean(config.deskPickup) && checkpointsOn;
    const pickable = (row) => row && (row.state === 'cancelled' || (row.state === 'failed' && row.error_code === 'actor.task.interrupted'));
    async function pickUp(row, events) {
        if (!pickupOn || !pickable(row)) return null;
        const current = placements.lastDeskKind(events || await store.eventsAfter(s, row.id, 0));
        if (!current) return null;
        const saved = await checkpoints.list(row.id);
        let resume = null;
        for (const cp of [...saved].reverse()) {
            const at = await checkpoints.at(row.id, cp.step);
            if (at && !acting(at)) { resume = at; break; }
        }
        if (!resume) return null;
        const allow = resume.state && Array.isArray(resume.state.allow) ? resume.state.allow : (resume.state && Array.isArray(resume.state.tools) ? resume.state.tools : []);
        return { current, kinds: placements.list(allow), steps: saved.map((cp) => Number(cp.step)), last: Number(resume.step) };
    }

    /**
     * What the person asked for, checked against this offer: { from, step, placement, checkpoint }, or a problem code.
     * Any acting tool the new run can do again is listed in `again`, for the person to see before it starts.
     */
    async function pickUpChoice(row, offer, input) {
        const placement = String(input.placement || '');
        if (!offer.kinds.some((k) => k.ready && k.kind === placement)) return { problem: 'placement' };
        const from = input.do === 'fork' ? 'fork' : 'resume';
        const step = from === 'resume' ? offer.last : Number(input.step);
        const checkpoint = offer.steps.includes(step) ? await checkpoints.at(row.id, step) : null;
        if (!checkpoint || acting(checkpoint)) return { problem: 'step' };
        return { from, step, placement, checkpoint, again: await actingAfterStep(row.id, checkpoint) };
    }

    r.post('/tasks/:id/pick-up', require('express').urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('This must be sent from openvibe.actor itself.');
        const parent = await store.getTask(s, req.params.id);
        if (!parent || parent.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        const body = req.body || {};
        let offer;
        let choice;
        try {
            offer = await pickUp(parent);
            if (offer) choice = await pickUpChoice(parent, offer, body);
        } catch (err) {
            return res.status(503).type('text/plain').send('Its saved steps could not be read just now, so nothing started. Try again in a moment.');
        }
        if (!offer) return res.status(404).type('text/plain').send('This task cannot be picked up.');
        const back = (code, extra = '') => res.redirect(303, `/tasks/${parent.id}?view=details&pickup=${encodeURIComponent(code)}${extra}#pick-up`);
        if (choice.problem) return back(choice.problem);
        const { from, step, placement } = choice;
        // An action the new run can do again (one done after this step, or one that was running when it stopped) is
        // shown to the person first, as the fork dialog does; only their "start it anyway" goes on.
        if (choice.again.length && body.again !== '1') {
            return back('again', `&do=${from}&step=${step}&placement=${encodeURIComponent(placement)}`);
        }
        const out = await createTask({
            s, config, engine,
            principal: { requester: requesterOf(req), project: null },
            body: { task: parent.task, mode: parent.mode, ...idem(formIdempotency('pickup', parent.id, body.key)) },
            parentId: parent.id, forkOfStep: step, forkChange: { kind: 'placement', placement, from },
        });
        if (out.code) return back(out.code);
        return res.redirect(303, `/tasks/${out.task.id}`);
    });

    r.get('/tasks/:id/compare/:otherId', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id) || !TASK_ID.test(req.params.otherId)) return res.redirect(303, '/tasks');
        const rowA = await store.getTask(s, req.params.id);
        const rowB = await store.getTask(s, req.params.otherId);
        const owner = requesterOf(req);
        // Owner checks on both: a stranger, or a task that is not theirs, gets the same 404 as no task at all.
        if (!rowA || !rowB || rowA.requester !== owner || rowB.requester !== owner) {
            return taskGone(req, res);
        }
        if (rowA.id === rowB.id) return res.redirect(303, `/tasks/${rowA.id}`);
        const [spansA, spansB, offerA, offerB] = await Promise.all([
            trace.spansFor(s, rowA.id), trace.spansFor(s, rowB.id),
            benchOffers.get(s, rowA.id, owner), benchOffers.get(s, rowB.id, owner),
        ]);
        const cmp = compareRuns.compare(rowA, rowB, { spansA, spansB, offerA, offerB, now: s.now() });
        return page(req, res, {
            title: 'Compare two runs',
            crumbs: [{ label: 'Your tasks', href: '/tasks' }, { label: 'Task', href: `/tasks/${rowA.id}` }, { label: 'Compare' }],
            styles: [showcase.STYLESHEET],
            css: ['css/task.css'],
            noReferrer: true,
            sharedScripts: ['ov-scroll.js'],
            body: comparePage(rowA, rowB, cmp, { spansA, spansB }),
        });
    });

    // ── The one question, the assumptions, the Challenge (stage V2-8) ──────
    // Every one of these is a plain form: they work without JavaScript, on a phone, one tap per option.
    const OPEN_STATES = ['queued', 'running', 'verifying', 'needs_you'];
    const CHALLENGE_ESTIMATE = 0.0015;

    r.post('/tasks/:id/answer', require('express').urlencoded({ extended: false, limit: '32kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('An answer must be sent from openvibe.actor itself.');
        const row = await store.getTask(s, req.params.id);
        const raw = req.body && req.body.answer;
        const text = String(Array.isArray(raw) ? raw[0] : raw || '').trim().slice(0, 2000);
        if (!row || row.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        if (!text) return res.redirect(303, `/tasks/${row.id}#question`);
        // The question the form answers (plan AW-06): a late or repeated post never answers the next one.
        const asked = req.body && req.body.question;
        const ok = await engine.answer(row.id, text, { question: String(Array.isArray(asked) ? asked[0] : asked || '').trim().slice(0, 20) });
        return res.redirect(303, `/tasks/${row.id}${ok ? '' : '?answer=gone'}`);
    });

    r.post('/tasks/:id/assumptions', require('express').urlencoded({ extended: false, limit: '32kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('An assumption edit must come from openvibe.actor itself.');
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        if (!OPEN_STATES.includes(row.state)) return res.redirect(303, `/tasks/${row.id}`);
        const text = String((req.body && req.body.assumptions) || '').slice(0, 2000);
        const out = await engine.assume(row.id, text);
        return res.redirect(303, `/tasks/${row.id}${out && out.ok ? '' : '?assume=gone'}#plan-card`);
    });

    // The plan's steps still to do are the person's too (plan 247): done steps stay; the run hears the new list.
    r.post('/tasks/:id/steps', require('express').urlencoded({ extended: false, limit: '32kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A step edit must come from openvibe.actor itself.');
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        if (!OPEN_STATES.includes(row.state)) return res.redirect(303, `/tasks/${row.id}`);
        const raw = req.body && req.body.steps;
        const text = String(Array.isArray(raw) ? raw[0] : raw || '').slice(0, 2000);
        const out = await engine.editSteps(row.id, text);
        // Back to the steps form, open, with what happened in it: taken, waiting for the run, or refused and why.
        const said = out && out.ok ? (out.queued ? 'queued' : 'done') : (out && out.reason === 'no steps were given' ? 'empty' : 'gone');
        return res.redirect(303, `/tasks/${row.id}?steps=${said}#steps-edit`);
    });

    /** The evidence item and the claim a Challenge would re-check, from a finished task's result. */
    function challengeTarget(result, ev) {
        const evidence = Array.isArray(result && result.evidence) ? result.evidence : [];
        const item = evidence.find((e) => e && String(e.id) === ev);
        if (!item) return null;
        const claims = result && result.checked && Array.isArray(result.checked.claims_detail) ? result.checked.claims_detail : [];
        const found = claims.find((c) => (Array.isArray(c.evidence) ? c.evidence : []).map(String).includes(ev));
        const claim = found || {
            claim: (inputText(item.input) || String(item.text || '')).slice(0, 300),
            kind: 'live', evidence: [ev], supported: true, confidence: 'likely',
        };
        return { item, claim, evidence };
    }

    function challengeSearch(row, signal) {
        return async (query) => {
            if (!ctx.registry) return { text: 'no search is configured', isError: true };
            return ctx.registry.run('search_web', { query }, { config, log: ctx.log, signal, requester: row.requester, now: () => s.now() });
        };
    }

    function challengePage(req, res, row, ev, target, { problem = null } = {}) {
        const left = Math.max(0, Number(row.budget_task) - Number(row.cost_usd || 0));
        const enough = left >= CHALLENGE_ESTIMATE;
        return page(req, res, {
            title: 'Challenge a claim', crumbs: [{ label: 'Your tasks', href: '/tasks' }, { label: 'Task', href: `/tasks/${row.id}` }, { label: 'Challenge' }], noReferrer: true,
            styles: [showcase.STYLESHEET], css: ['css/task.css'],
            body: html`<article class="challenge-page">
<h1>Challenge this claim</h1>
<p><a href="/tasks/${row.id}#ev-${ev}">Back to the task</a></p>
<section class="challenge-card">
<p class="challenge-claim"><b>${target.claim.claim}</b></p>
<p class="muted small">A counter-evidence search re-reads this claim: one web search and one cheap model read. It runs against this task's own allowance and is shown with the evidence, never silently.</p>
<p>Estimate: <b>about ${usd(CHALLENGE_ESTIMATE)}</b> · this task has ${usd(left)} of its ${usd(Number(row.budget_task) || 0)} left.</p>
${problem ? notice(problem, 'warn') : ''}
${enough ? html`<form method="post" action="/tasks/${row.id}/challenge">
<input type="hidden" name="ev" value="${ev}">
<button class="sc-btn sc-primary" type="submit">Run the challenge</button>
<a class="sc-btn" href="/tasks/${row.id}#ev-${ev}">Cancel</a>
</form>` : html`<p class="notice warn">This task's allowance is spent, so no counter-search can run. The claim stays as graded on the page.</p><p><a class="sc-btn" href="/tasks/${row.id}#ev-${ev}">Back</a></p>`}
</section>
</article>`,
        });
    }

    r.get('/tasks/:id/challenge', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        const ev = /^E\d{1,3}$/.test(String(req.query.ev || '')) ? String(req.query.ev) : null;
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req) || row.state !== 'succeeded' || !ev) return res.redirect(303, '/tasks');
        const result = row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) : {};
        const target = challengeTarget(result, ev);
        if (!target) return res.redirect(303, `/tasks/${row.id}#ev-${ev}`);
        return challengePage(req, res, row, ev, target);
    });

    r.post('/tasks/:id/challenge', require('express').urlencoded({ extended: false, limit: '32kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A challenge must be sent from openvibe.actor itself.');
        const ev = /^E\d{1,3}$/.test(String((req.body && req.body.ev) || '')) ? String(req.body.ev) : null;
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req) || row.state !== 'succeeded' || !ev) return res.redirect(303, '/tasks');
        const result = row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) : {};
        const target = challengeTarget(result, ev);
        if (!target) return res.redirect(303, `/tasks/${row.id}#ev-${ev}`);
        const left = Math.max(0, Number(row.budget_task) - Number(row.cost_usd || 0));
        if (left < CHALLENGE_ESTIMATE) return challengePage(req, res, row, ev, target, { problem: 'This task\'s allowance is spent, so the challenge did not run.' });
        if (!ctx.models) return challengePage(req, res, row, ev, target, { problem: 'No model is configured to check the counter-evidence.' });
        const tracer = trace.createTracer({ store: s, taskId: row.id, log: ctx.log, now: () => s.now() });
        let out;
        try {
            out = await confidence.challenge({
                claim: target.claim, evidence: target.evidence, task: row.task, mode: row.mode, models: ctx.models,
                search: challengeSearch(row), writerFamily: result.family || null, signal: undefined, now: () => s.now(), trace: tracer,
                budgetLeft: () => Math.max(0, Number(row.budget_task) - Number(row.cost_usd || 0)),
            });
        } catch (err) {
            return challengePage(req, res, row, ev, target, { problem: `The challenge did not finish: ${(err && err.message) || err}`.slice(0, 400) });
        }
        const cost = Number(out.cost_usd) || 0;
        if (out.skipped) return challengePage(req, res, row, ev, target, { problem: 'The counter-evidence search is not available right now.' });
        // The person's own allowance pays for it, as it did for the task; the deduction is the same two rows every task uses.
        const spent = Number(row.cost_usd || 0) + cost;
        await store.updateTask(s, row.id, { cost_usd: spent, free_usd: spent });
        if (cost > 0) await store.addSpend(s, row.requester, cost);
        // The challenge lands on this evidence item and on every claim that cites it; the answer text is not rewritten.
        const evidence = (Array.isArray(result.evidence) ? result.evidence : []).map((e) => (e && String(e.id) === ev ? { ...e, challenge: out.claim.challenge } : e));
        let claims = Array.isArray(result.checked && result.checked.claims_detail) ? result.checked.claims_detail : [];
        claims = claims.map((c) => ((Array.isArray(c.evidence) ? c.evidence : []).map(String).includes(ev)
            ? { ...c, confidence: out.claim.confidence, challenge: out.claim.challenge }
            : c));
        const confidenceCounts = claims.reduce((acc, c) => { const k = c.confidence || 'unverified'; acc[k] = (acc[k] || 0) + 1; return acc; }, { sure: 0, likely: 0, unverified: 0, unsure: 0 });
        const checked = { ...(result.checked || {}), claims_detail: claims, confidence: confidenceCounts };
        await store.updateTask(s, row.id, { result: { ...result, evidence, checked } });
        const verdict = out.claim.challenge || {};
        const text = `Challenged evidence ${ev}: ${verdict.verdict || 'unclear'}${verdict.why ? ` — ${verdict.why}` : ''}`.slice(0, 500);
        await store.appendEvent(s, row.id, { at: s.iso(), kind: 'output', step: 'challenge', agent: LOOP_AGENT, text, is_error: out.claim.confidence === 'unsure' || undefined });
        return res.redirect(303, `/tasks/${row.id}#ev-${ev}`);
    });

    // ── Your tasks ───────────────────────────────────────────
    r.get('/tasks', async (req, res) => {
        if (!signedIn(req)) {
            return page(req, res, { title: 'Your tasks', crumbs: [{ label: 'Your tasks' }], body: html`<h1>Your tasks</h1><p>Sign in to see the tasks you gave Actor.</p><p><a class="sc-btn sc-primary" href="/auth/login?next=%2Ftasks">Sign in</a></p>` });
        }
        const before = typeof req.query.before === 'string' && TASK_ID.test(req.query.before) ? req.query.before : null;
        const show = TASK_FILTERS.some((f) => f[0] === req.query.show) ? req.query.show : 'all';
        const filter = TASK_FILTERS.find((f) => f[0] === show);
        const pageRows = await store.listTasks(s, requesterOf(req), { limit: 30, before, states: filter[2], ...(filter[3] || {}) });
        const today = await store.spendToday(s, requesterOf(req));
        const offers = await benchOffers.list(s, requesterOf(req));
        const used = tier.perDayUsd > 0 ? Math.min(100, Math.round((Number(today.usd) / tier.perDayUsd) * 100)) : 0;
        const left = Math.max(0, tier.perDayUsd - Number(today.usd));
        const showHref = (key, extra = '') => `/tasks${key === 'all' ? '' : `?show=${key}`}${extra}`;
        const rows = pageRows.rows.map((t) => {
            const result = t.result ? (typeof t.result === 'string' ? JSON.parse(t.result) : t.result) : null;
            const agent = result && result.agent ? ((catalog.byId(result.agent) || {}).name || result.agent) : null;
            const cost = t.cost_usd == null ? null : usd(Number(t.cost_usd));
            const unfinished = t.state === 'succeeded' && handoffs.isUnfinished(result);
            return html`<li class="tk-row"><a href="/tasks/${t.id}"><span class="tk-state tk-${unfinished ? 'unfinished' : (ROW_KIND[t.state] || 'plain')}"><i aria-hidden="true"></i>${unfinished ? 'Not finished' : (TASK_STATE_WORD[t.state] || t.state)}</span><span class="tk-text">${t.task}</span><span class="tk-meta">${agent ? html`<span>${agent}</span>` : ''}${cost && cost !== '$0' ? html`<span>${cost}</span>` : ''}<span>${time(t.created_at)}</span></span></a>${['wait', 'live', 'you'].includes(ROW_KIND[t.state]) ? '' : html`<form class="tk-remove" method="post" action="/tasks/${t.id}/remove"><input type="hidden" name="show" value="${show}"><button type="submit" title="Remove" aria-label="Remove from your tasks: ${t.task.slice(0, 60)}">${raw(require('openvibe-shared/glyphs').svg('trash', { size: 18 }))}</button></form>`}</li>`;
        });
        // After a Remove: what happened, and the way back.
        const removed = typeof req.query.removed === 'string' && TASK_ID.test(req.query.removed) ? req.query.removed : null;
        const notice = removed ? html`<div class="tk-notice" role="status"><span>Removed from your lists.</span><form method="post" action="/tasks/${removed}/restore"><input type="hidden" name="show" value="${show}"><button class="sc-btn" type="submit">Undo</button></form></div>`
            : req.query.busy === '1' ? html`<div class="tk-notice" role="status"><span>That one is still working. Stop it first, then remove it.</span></div>` : '';
        page(req, res, {
            title: 'Your tasks', styles: [showcase.STYLESHEET], scripts: ['js/tasks.js'],
            body: html`<div class="tk-page">
<header class="tk-head"><h1>Your tasks</h1>
<div class="tk-today"><div class="tk-meter" role="img" aria-label="${`${used}% of today's free allowance used`}"><span style="width:${used}%"></span></div>
<p><b>${today.tasks}</b> of ${tier.tasksPerDay} free tasks today · <b>${usd(left)}</b> of ${usd(tier.perDayUsd)} left · kept ${store.RETENTION_DAYS} days</p>
<p class="tk-links"><a href="/memory">Memory</a><a href="/me/spend">What you have spent</a><a href="/chat">Chat</a></p></div>
</header>
${taskForm(req.viewer, { today })}
${notice}
<nav class="tk-filters" aria-label="Show tasks">${TASK_FILTERS.map(([key, label]) => html`<a class="tk-chip" href="${showHref(key)}"${key === show ? raw(' aria-current="page"') : ''}>${label}</a>`)}</nav>
${rows.length ? html`<ul class="tk-list" data-tk-list>${rows}</ul>`
        : html`<div class="tk-empty"><p>${show === 'all' ? 'No tasks yet. Write one above, or ask in Chat.' : `Nothing here: no tasks are ${filter[1].toLowerCase()}.`}</p>${show === 'all' ? '' : html`<p><a href="/tasks">Show all your tasks</a></p>`}</div>`}
${pageRows.next ? html`<p class="tk-more"><a href="${showHref(show, `${show === 'all' ? '?' : '&'}before=${pageRows.next}`)}" data-tk-more>Older tasks</a></p>` : ''}
${offers.length ? html`<h2>Offered as Bench cases</h2>
${table(['Case', 'Offered', ''], offers.map((o) => [
                html`<a href="/tasks/${o.task_id}">${o.text.length > 90 ? `${o.text.slice(0, 89)}…` : o.text}</a>`,
                time(o.offered_at),
                html`<form method="post" action="/tasks/${o.task_id}/bench-offer/withdraw"><button class="sc-btn" type="submit">Withdraw</button></form>`,
            ]))}` : ''}
</div>`,
        });
    });

    // ── One task ─────────────────────────────────────────────
    // Read top to bottom: what was asked and where it stands, the outcome (the answer, why it did not finish, or the
    // live progress), then how it went — one block per agent that tried, its steps, its check, and a refused answer
    // folded away — and why that agent, folded.
    const STATE_TEXT = { queued: 'Waiting to start', running: 'Working', verifying: 'Checking the answer', needs_you: 'Waiting for you', succeeded: 'Done', failed: 'Didn\'t finish', cancelled: 'Cancelled' };
    const CLASS_TEXT = { answer: 'Answer', lookup: 'Lookup', research: 'Research', web: 'Web search', code: 'Code', robot: 'Your robot', computer: 'Your computer' };

    // What the agent last saw (agents/looks.js): its task's owner only, never cached.
    r.get('/tasks/:id/look', async (req, res) => {
        const row = TASK_ID.test(req.params.id) ? await store.getTask(s, req.params.id) : null;
        const mine = Boolean(row && signedIn(req) && row.requester === requesterOf(req));
        const allowed = mine || (row && sharing ? await sharing.canView(req.viewer, row.id).catch(() => false) : false);
        const look = allowed ? looks.get(row.id) : null;
        if (!look) return res.status(404).type('text').send('No picture');
        res.setHeader('Cache-Control', 'private, no-store');
        res.type(look.format === 'png' ? 'image/png' : 'image/jpeg').send(look.data);
    });

    // A file or chart the task made (Actor v2, stage V2-4): the owner's own bytes, out of Actor's own database. The
    // task's own auth decides who may open it: another person gets the same 404 as a task that does not exist.
    //
    // The bytes are served as they are — an SVG as image/svg+xml, an HTML page as text/html — but always in a
    // sandbox with nothing allowed to load, and never sniffed (nosniff). Only a raster image is shown in place;
    // an SVG or an HTML page is a download unless it is shown with <img>.
    r.get('/tasks/:id/files/:artifact', async (req, res) => {
        const row = TASK_ID.test(req.params.id) ? await store.getTask(s, req.params.id) : null;
        const mine = Boolean(row && signedIn(req) && row.requester === requesterOf(req));
        const allowed = mine || (row && sharing ? await sharing.canView(req.viewer, row.id).catch(() => false) : false);
        if (!allowed) return res.status(404).type('text').send('No such file');
        const found = await findArtifact(s.db, row.id, req.params.artifact);
        if (!found) return res.status(404).type('text').send('No such file');
        // A picture of the owner's screen (their Day journal's) is theirs alone, not the shared run's.
        if (!mine && await isJournalPicture(s.db, row.id, found.id).catch(() => true)) return res.status(404).type('text').send('No such file');
        return sendArtifact(res, found);
    });

    // ── A task as a Bench case (stage V2-10) ──────────────────
    // The button on a finished task opens this preview: exactly the task text and the final answer, never the evidence,
    // files, memory or trace. Only its owner sees it, and only a POST from that page (checked same-origin) offers it.
    const BENCH_ERROR = {
        'actor.bench.no_answer': 'This task has no answer to offer.',
    };
    async function benchPage(req, res, { error = null } = {}) {
        const row = TASK_ID.test(req.params.id) && signedIn(req) ? await store.getTask(s, req.params.id) : null;
        if (!row || row.requester !== requesterOf(req)) {
            return taskGone(req, res, { crumbs: [{ label: 'Your tasks', href: '/tasks' }, { label: 'Task' }] });
        }
        const result = row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) : null;
        if (row.state !== 'succeeded' || !result || !result.answer) return res.redirect(303, `/tasks/${row.id}`);
        const existing = await benchOffers.get(s, row.id, requesterOf(req));
        const clean = String(result.answer);
        const why = error ? (BENCH_ERROR[error] || 'The offer could not be made. Try again in a moment.') : null;
        return page(req, res, {
            title: 'Offer as a Bench case',
            crumbs: [{ label: 'Your tasks', href: '/tasks' }, { label: 'Task', href: `/tasks/${row.id}` }, { label: 'Offer as a Bench case' }],
            styles: [showcase.STYLESHEET], css: ['css/task.css'], noReferrer: true,
            body: html`<h1>Offer as a Bench case</h1>
<p class="muted">This is exactly what would be shared with OpenVibe.Bench: the task and the final answer. Nothing else leaves Actor. OpenVibe.Bench has no case intake yet, so the offer waits here until the handover.</p>
${why ? notice(why, 'warn') : ''}
<section class="bench-preview-wrap">
<h2>Task</h2>
<pre class="bench-preview">${row.task}</pre>
<h2>Answer</h2>
<pre class="bench-preview">${clean}</pre>
</section>
<p class="muted small">Not shared: the evidence, the files, your memory, the trace, your account.</p>
${existing ? html`<div class="notice" role="status">Already offered ${time(existing.offered_at)}.</div>
<form method="post" action="/tasks/${row.id}/bench-offer/withdraw"><button class="sc-btn" type="submit">Withdraw the offer</button></form>`
        : html`<form method="post" action="/tasks/${row.id}/offer-bench" class="inline"><button class="sc-btn sc-primary" type="submit">Confirm and offer</button></form> <a class="sc-btn" href="/tasks/${row.id}">Cancel</a>`}`,
        });
    }

    r.get('/tasks/:id/offer-bench', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        const error = typeof req.query.error === 'string' ? req.query.error.slice(0, 64) : null;
        return benchPage(req, res, { error });
    });

    r.post('/tasks/:id/offer-bench', require('express').urlencoded({ extended: false, limit: '64kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('An offer must be sent from openvibe.actor itself.');
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        const result = row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) : null;
        if (row.state !== 'succeeded' || !result || !result.answer) return res.redirect(303, `/tasks/${row.id}`);
        const out = await benchOffers.offer(s, { taskId: row.id, owner: row.requester, text: row.task, answer: result.answer, now: () => s.now() });
        if (out.error) return res.redirect(303, `/tasks/${row.id}/offer-bench?error=${encodeURIComponent(out.error)}`);
        return res.redirect(303, `/tasks/${row.id}#bench`);
    });

    r.post('/tasks/:id/bench-offer/withdraw', require('express').urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A withdrawal must come from openvibe.actor itself.');
        const row = await store.getTask(s, req.params.id);
        if (!row || row.requester !== requesterOf(req)) return res.status(404).type('text/plain').send('No such task');
        await benchOffers.withdraw(s, row.id, row.requester);
        return res.redirect(303, `/tasks/${row.id}#bench`);
    });

    r.get('/tasks/:id', async (req, res) => {
        const read = TASK_ID.test(req.params.id) ? await store.getTask(s, req.params.id) : null;
        const mine = Boolean(read && signedIn(req) && read.requester === requesterOf(req));
        // Its owner looking again at a hand-off Actor stopped following: where the Codes task stands now (engine.js).
        const row = mine && engine && typeof engine.refreshHandoff === 'function' ? await engine.refreshHandoff(read, requesterOf(req)).catch(() => read) : read;
        if (!row) {
            return taskGone(req, res);
        }
        if (!mine) {
            const allowed = sharing ? await sharing.canView(req.viewer, row.id).catch(() => false) : false;
            if (!allowed) {
                const audience = sharing ? await sharing.audienceOf(row.id).catch(() => null) : null;
                if (audience === 'people') return sharedGate(req, res, row.id);
                return taskGone(req, res);
            }
        }
        if (mine && req.get('sec-fetch-mode') === 'navigate' && req.query.view !== 'details') {
            return res.redirect(303, `/chat/${req.params.id}#t-${req.params.id}`);
        }
        const shared = !mine;
        const t = store.toWire(row, { baseUrl: config.baseUrl });
        const events = await store.eventsAfter(s, row.id, 0);
        // A turn that asked before a coding task is never Done: its pill says where the yes stands, to its owner only; a
        // reader it was shared with sees that it asked its owner (tasks/approval-follow.js).
        const asking = await approvalFollow.followOf(s, row, mine ? requesterOf(req) : null);
        const pill = asking ? approvalFollow.view(asking).pill
            : handoffs.isUnfinished(t.result) ? { cls: 'unfinished', text: 'Not finished' } : { cls: t.state, text: STATE_TEXT[t.state] };
        const deliveries = !shared && row.webhooks ? await ctx.webhooks.forTask(row.id) : [];
        const live = store.OPEN.includes(row.state);
        const waiting = row.state === 'needs_you';
        const open = live || waiting;
        const questionEvent = [...events].reverse().find((e) => e.kind === 'output' && e.step === 'question');
        const question = !shared && waiting && questionEvent ? {
            text: String(questionEvent.text || ''),
            options: Array.isArray(questionEvent.options) ? questionEvent.options : [],
            // The resume card (stage V2-9): the run was stopped inside an action, not before it started.
            kind: questionEvent.question_kind === 'acting' ? 'acting' : 'question',
            // Which question this is (plan AW-06): the form names it, so a late post never answers the next one.
            seq: questionEvent.seq,
        } : null;
        // The acting card (stage V2-9) says the task is waiting once; the box under it must not say it again.
        const actingCard = Boolean(question && question.kind === 'acting');
        // A stopped skill run is offered again only while its skill is offered as it was (skills.rerunnable, the rule
        // the retry route keeps); a catalogue that cannot be read offers no Try again rather than a false one.
        let rerun = { ok: true };
        if (row.state === 'failed' || row.state === 'cancelled') {
            try { rerun = await skills.rerunnable(s, row, row.requester); } catch (err) { rerun = { ok: false, why: 'The skills catalogue could not be read, so this run cannot start again right now.' }; }
        }
        const answerProblem = req.query.answer === 'gone' ? 'That question is no longer waiting for an answer. The task may have finished or been restarted; ask again.' : null;
        const assumeProblem = req.query.assume === 'gone' ? 'Those assumptions could not be changed: the task is no longer running.' : null;
        // A step edit's outcome (plan 247), said inside the open steps form the person sent it from.
        const stepsNotice = !shared && Object.prototype.hasOwnProperty.call(STEPS_NOTICE, req.query.steps) ? STEPS_NOTICE[req.query.steps] : null;
        const stepsEditable = !shared && (live || (waiting && !(question && question.kind === 'acting')));
        const cls = (events.find((e) => e.step === 'plan' && !e.agent && /"(\w+)" task/.test(e.text || '')) || { text: '' }).text.match(/"(\w+)"/);
        const kind = cls ? CLASS_TEXT[cls[1]] || cls[1] : null;
        const desk = !shared && open ? store.deskFrom(events) : null;
        const look = shared ? null : looks.get(row.id);
        const parentRow = row.parent_id ? await store.getTask(s, row.parent_id) : null;
        // A reader it was shared with sees the run it follows only when they may open it: a private parent's words never
        // show on its shared follow-up (nor its compare link, its owner's page).
        const parentTask = parentRow && parentRow.requester === row.requester
            && (!shared || (sharing ? await sharing.canView(req.viewer, parentRow.id).catch(() => false) : false)) ? parentRow : null;
        const follows = !shared && t.state === 'succeeded' ? await store.followUps(s, row) : [];
        // The saved steps (stage V2-9) and the runs this one can be compared with. A running task has no fork dialog.
        const saved = !shared && !open && checkpointsOn ? await checkpoints.list(row.id) : [];
        // This run's own reads and actions (plan 18, AW-06), from its newest checkpoint, once it is not running.
        // An action the checkpoint holds as started is settled by the task's own event log, as boot recovery settles
        // it (store.actionOutcomes); a log that cannot be read settles nothing.
        const account = !shared && !live && checkpointsOn
            ? await checkpoints.last(row.id).then(async (cp) => {
                if (!cp || !cp.state) return null;
                const calls = Array.isArray(cp.state.acting) ? cp.state.acting.filter((a) => a && typeof a === 'object' && a.call_id != null) : [];
                const outcomes = calls.length ? await store.actionOutcomes(s, row.id, calls).catch(() => new Map()) : new Map();
                return sessionAccount(cp.state.seen, row.id, { acting: cp.state.acting, partial: seenPartial(cp.state), outcomes });
            }, () => ({ unreadable: true }))
            : null;
        const forks = shared || row.state === 'queued' ? [] : await store.forks(s, row);
        const others = !shared && !open && (row.state === 'succeeded' || row.state === 'failed')
            ? await store.recentSucceeded(s, row.requester, row.id, 4) : [];
        // A saved step that cannot be read hides the card (the POST says why); it never offers an older step instead.
        // A skill run whose skill is not offered as it was any more is not picked up either (plan 127): its Resume and
        // Fork would start the old instructions, which createTask refuses.
        const pickup = shared || !rerun.ok ? null : await pickUp(row, events).catch(() => null);
        const pickupChoice = pickup && req.query.pickup === 'again' ? await pickUpChoice(row, pickup, req.query).catch(() => null) : null;
        const pickupAgain = pickupChoice && !pickupChoice.problem && pickupChoice.again.length
            ? { from: pickupChoice.from, step: pickupChoice.step, placement: pickupChoice.placement, tools: pickupChoice.again } : null;
        const pickupProblem = pickup && typeof req.query.pickup === 'string' && !pickupAgain ? (PICKUP_PROBLEM[req.query.pickup] || 'That could not start. Try again in a moment.') : null;
        const forkProblem = req.query.fork === 'gone' ? 'That saved step is no longer there, so it could not be forked. Pick another step below.' : null;
        const offer = !shared && t.state === 'succeeded' ? await benchOffers.get(s, row.id, requesterOf(req)) : null;
        const skillDraft = !shared && t.state === 'succeeded' && /^agent:agt_/.test(String(row.via || ''))
            ? await s.db.maybe("SELECT * FROM actor_agent_proposals WHERE owner = $1 AND agent_id = $2 AND from_task = $3 AND kind = 'skill' AND state = 'pending'", [row.requester, row.via.slice(6), row.id]) : null;
        const spans = await trace.spansFor(s, row.id);
        const followProblem = typeof req.query.follow === 'string' ? (FOLLOW_ERROR[req.query.follow] || 'That follow-up could not start. Try again in a moment.') : null;
        const planEvent = [...events].reverse().find((e) => e.kind === 'output' && e.step === 'plan' && taskEvents.plan(e.text));
        const stated = planEvent ? taskEvents.plan(planEvent.text) : null;
        const plan = (t.result && t.result.plan && Array.isArray(t.result.plan.steps) && t.result.plan.steps.length ? t.result.plan : null)
            || stated;
        // The answer's result carries the steps; the plan event carries the brain's ledgers. Keep both on the page.
        if (plan && stated && !plan.ledger) { plan.ledger = stated.ledger; plan.progress = plan.progress || stated.progress; }
        page(req, res, {
            title: row.task.length > 60 ? `${row.task.slice(0, 59)}…` : row.task,
            crumbs: [{ label: 'Your tasks', href: '/tasks' }, { label: 'Task' }],
            // How it went is the agents' session (openvibe-shared/agent-session.js, js/task.js mounts it from the events
            // below and, while the task runs, from its live stream); the attempts drawn here stay for a page without scripts.
            scripts: ['js/task-events.js', 'js/task.js'],
            sharedScripts: ['agent-session.js', 'ov-share.js'],
            styles: [showcase.STYLESHEET, 'ov-share.css'],
            css: ['css/task.css'],
            noReferrer: true,
            body: html`${live ? raw('<noscript><meta http-equiv="refresh" content="4"></noscript>') : ''}
<article class="task state-${t.state}${open ? ' has-run-bar' : ''}" data-task="${row.id}" data-last="${row.last_seq}" data-open="${live ? '1' : ''}" data-owner="${shared ? '0' : '1'}" data-bot="${botPages}">
<header class="task-head">
<p class="task-status"><span class="pill pill-${pill.cls}">${pill.text}</span>${kind ? html`<span class="chip">${kind}</span>` : ''}<span class="chip">${MODE_LABEL[t.mode]}</span><span class="chip" id="task-cost">${t.cost ? usd(t.cost.usd) : '$0'} of ${usd(t.budget.per_task_usd)}</span>${time(t.created_at)}</p>
${parentTask ? html`<p class="follows-on">${row.fork_of_step != null
            ? html`Forked from step ${row.fork_of_step} of <a href="/tasks/${parentTask.id}">${parentTask.task.length > 90 ? `${parentTask.task.slice(0, 89)}…` : parentTask.task}</a>${shared ? '' : html` · ${compareLink(row, parentTask)}`}`
            : html`Following up on <a href="/tasks/${parentTask.id}">${parentTask.task.length > 90 ? `${parentTask.task.slice(0, 89)}…` : parentTask.task}</a>`}</p>` : ''}
<h1 class="task-text">${row.task}</h1>
</header>
${open ? runBar(t, row, { stop: !shared }) : ''}
${shared ? html`<p class="muted">${shareButton(row, false)} <span class="small">This run was shared with you. Only its owner can change it.</span></p>` : html`<p>${shareButton(row, true)}</p>`}
${answerProblem ? notice(answerProblem, 'warn') : ''}
${assumeProblem ? notice(assumeProblem, 'warn') : ''}
${forkProblem ? notice(forkProblem, 'warn') : ''}
${question ? questionCard(row, question) : ''}
${outcome(t, row, { acting: actingCard, rerun })}
${skillDraft ? require('./skill-draft-card').card(row.via.slice(6), skillDraft) : ''}
${!shared && t.state === 'succeeded' ? benchBlock(row, offer) : ''}
${!shared && t.state === 'succeeded' ? followBlock(row, follows, followProblem) : ''}
${pickup ? pickUpCard(row, { ...pickup, problem: pickupProblem, again: pickupAgain }) : ''}
${!shared ? sessionAccountBlock(account) : ''}
${!shared ? savedStepsBlock(row, saved, spans) : ''}
${!shared ? relatedRunsBlock(row, { forks, others }) : ''}
${stepsNotice && !(open && stepsEditable) ? notice(stepsNotice.text, stepsNotice.tone) : ''}
${open ? planCard(plan, { editable: stepsEditable, taskId: row.id, stepsNotice, live: true }) : ''}
${!shared && open ? html`<section class="desk-card" id="desk-card" aria-live="polite"${desk ? '' : raw(' hidden')}>
<p><strong>Your agent is working on a desk of its own</strong><span id="desk-kind">${desk && desk.kind === 'browser' ? ' (a browser)' : ''}</span>. Watch it live, and take it over whenever you like: while you use it, the agent waits; when you stop, it goes on.</p>
<a class="sc-btn sc-primary" id="desk-link" href="${desk ? desk.url : linkPages}" rel="noopener" target="_blank">Watch and take over</a>
</section>` : ''}
${open || look ? html`<figure class="last-look" id="last-look"${look ? '' : raw(' hidden')}>
<a id="last-look-link" href="${look ? `/tasks/${row.id}/look?at=${look.at}` : '#'}" target="_blank" rel="noopener" title="Open it full size"><img id="last-look-img" src="${look ? `/tasks/${row.id}/look?at=${look.at}` : ''}" alt="The screen your agent last looked at"${look && look.width ? raw(` width="${Number(look.width)}" height="${Number(look.height)}"`) : ''} loading="lazy"></a>
<figcaption class="muted small">What your agent last saw on the screen${look ? html` · ${time(new Date(look.at).toISOString())}` : ''}</figcaption>
</figure>` : ''}
${waiting ? html`<p class="muted small live-note" id="waiting-note">Waiting for your answer.${actingCard ? '' : ' The task keeps its place and its budget while you decide.'}</p>
<section class="how" aria-labelledby="h-how"><h2 id="h-how">How it went</h2><div class="attempts" id="attempts">${attemptsOf(events).map(attemptBlock)}</div><script type="application/json" id="task-events">${raw(JSON.stringify(events.slice(-3000)).replace(/</g, '\\u003c'))}</script></section>` : html`<section class="how" aria-labelledby="h-how"><h2 id="h-how">How it went</h2>
${!open && plan ? planCard(plan, { evidence: t.state === 'succeeded' && t.result && Array.isArray(t.result.evidence) ? t.result.evidence : [] }) : ''}
${checkStep(t)}
<div class="attempts" id="attempts">${attemptsOf(events).map(attemptBlock)}</div>
${traceBlock(spans, row.id)}
<script type="application/json" id="task-events">${raw(JSON.stringify(events.slice(-3000)).replace(/</g, '\\u003c'))}</script>
${live ? html`<p class="muted small live-note" id="live-note"><span class="dot-pulse" aria-hidden="true"></span> Updating as the agent works.</p>` : ''}
</section>`}
${t.explanation ? explanationBlock(t.explanation) : ''}
${deliveries.length ? deliveriesBlock(deliveries) : ''}
<p class="muted small api-hint">In code: <code>GET /api/v1/tasks/${row.id}</code> · <a href="/docs">API</a></p>
</article>`,
        });
    });

    /**
     * The run header on a phone (plan 247): the state, what it has cost and Stop stay in reach while the person reads
     * the plan and its evidence. It sits in the page's flow and sticks under the site bar, one line high (task.css);
     * the content below keeps a scroll margin of its height, so a step or evidence item jumped to lands below it.
     * Wider screens have the task head and the outcome card's Cancel. Only the task's person gets Stop.
     */
    function runBar(t, row, { stop }) {
        return html`<div class="run-bar" id="run-bar" role="group" aria-label="This run">
<span class="pill pill-${t.state}" id="run-bar-state">${STATE_TEXT[t.state]}</span>
<span class="run-bar-cost" id="run-bar-cost">${t.cost ? usd(t.cost.usd) : '$0'} of ${usd(t.budget.per_task_usd)}</span>
${stop ? html`<form method="post" action="/tasks/${row.id}/cancel" class="run-bar-stop"><button class="sc-btn" type="submit">Stop</button></form>` : ''}
</div>`;
    }

    /** The task's webhook deliveries: where, which state, and how it went (the receiver's answer code only). */
    const DELIVERY_TEXT = { pending: 'Waiting to retry', sending: 'Sending', delivered: 'Delivered', failed: 'Not delivered' };
    function deliveriesBlock(rows) {
        return html`<details class="deliveries"><summary>Webhooks (${rows.length})</summary>
${table(['State', 'Endpoint', 'Delivery', 'Attempts'], rows.map((d) => [
            html`<code>${d.state}</code>`, html`<code class="small">${d.url}</code>`,
            html`${DELIVERY_TEXT[d.status] || d.status}${d.last_status ? html` <span class="muted small">(${d.last_status})</span>` : ''}`, String(d.attempts),
        ]))}</details>`;
    }

    /**
     * The one question a high-risk ambiguous task may ask (stage V2-8): one tap per option, plus a box for the person's
     * own words. A plain POST; it works without JavaScript and on a phone.
     */
    function questionCard(row, question) {
        const acting = question.kind === 'acting';
        return html`<section class="question-card${acting ? ' question-act' : ''}" id="question" aria-labelledby="h-question">
<h2 id="h-question">${acting ? 'Actor was stopped mid-action' : 'Before Actor starts, one question'}</h2>
<p class="q-text">${question.text}</p>
<form method="post" action="/tasks/${row.id}/answer" class="q-options"><input type="hidden" name="question" value="${question.seq}">
${question.options.map((o) => html`<button class="sc-btn q-option" type="submit" name="answer" value="${o}">${o}</button>`)}
</form>
${acting ? html`<p class="muted small">Check what happened before choosing. <b>It happened, go on</b> records that it did, without running the tool again; <b>Run it again</b> deliberately runs it once more.</p>` : html`<form method="post" action="/tasks/${row.id}/answer" class="q-own"><input type="hidden" name="question" value="${question.seq}">
<label for="q-own-text">Or answer in your own words</label>
<div class="q-own-row"><input id="q-own-text" name="answer" type="text" maxlength="2000" required placeholder="Your answer…"><button class="sc-btn" type="submit">Answer</button></div>
</form>
<p class="muted small">One question per task, before any work starts. The answer joins this task as your words.</p>`}
</section>`;
    }

    /**
     * The plan the agent works through: each sub-goal done, in hand or next, and what it assumed. A live task's card is
     * there before the first plan (hidden), so js/task.js can fill it as the plan arrives and changes. While the task
     * runs, the assumptions are the person's to edit: a plain form whose send is a follow-up turn (stage V2-8).
     */
    function planCard(plan, opts = {}) {
        const STATE = { done: 'done', active: 'working on it', todo: 'next' };
        const steps = plan ? plan.steps : [];
        const assumptions = plan ? plan.assumptions : [];
        const ledger = plan && plan.ledger ? plan.ledger : null;
        const progress = plan && plan.progress ? plan.progress : null;
        // What each step found (plan 247). A finished task: chips that open the same evidence as the answer's, for ids
        // the result has. A running task (opts.live), as js/task.js draws it live: marks, since there is no Evidence fold
        // to open yet.
        const known = new Map((Array.isArray(opts.evidence) ? opts.evidence : []).filter((e) => e && /^E\d{1,3}$/.test(String(e.id))).map((e) => [String(e.id), e]));
        const stepIds = (st) => (Array.isArray(st.evidence) ? [...new Set(st.evidence.map(String))] : []).filter((id) => /^E\d{1,3}$/.test(id));
        const found = (st) => stepIds(st).filter((id) => known.has(id));
        const stepEvidence = (ids) => html`<span class="ps-ev"><span class="ps-ev-k">Found</span>${ids.map((id) => {
            const e = known.get(id);
            const label = `Evidence ${id.slice(1)}: ${toolLabel(e.tool)}${inputText(e.input) ? `, ${inputText(e.input)}` : ''}`;
            return html`<a class="ev" href="#ev-${id}" data-ev="${id}" aria-label="${label}" title="${label}">${id.slice(1)}</a>`;
        })}</span>`;
        const liveFound = (st) => {
            const ids = opts.live ? stepIds(st) : [];
            return ids.length ? html`<span class="ps-ev"><span class="ps-ev-k">Found</span>${ids.map((id) => html`<span class="ev" title="Evidence ${id.slice(1)}">${id.slice(1)}</span>`)}</span>` : '';
        };
        const stepFound = (st) => (opts.live ? liveFound(st) : found(st).length ? stepEvidence(found(st)) : '');
        return html`<section class="plan-card" id="plan-card" aria-labelledby="h-plan"${steps.length ? '' : raw(' hidden')}>
<h2 id="h-plan">The plan</h2>
<ol class="plan" id="plan-steps">${steps.map((st) => html`<li class="ps is-${STATE[st.state] ? st.state : 'todo'}"><span class="ps-mark" aria-hidden="true"></span><span class="ps-goal">${st.goal}</span><span class="sr-only"> (${STATE[st.state] || 'next'})</span>${stepFound(st)}</li>`)}</ol>
${opts.editable ? html`<form method="post" action="/tasks/${opts.taskId}/assumptions" class="assume-form">
<label for="assume-text">Assumptions (one per line; changing them tells the agent how to read the task)</label>
<textarea id="assume-text" name="assumptions" rows="5" maxlength="2000">${assumptions.join('\n')}</textarea>
<button class="sc-btn" type="submit">Update assumptions</button>
</form>
<details class="steps-edit" id="steps-edit"${opts.stepsNotice ? raw(' open') : ''}>
<summary>Change the steps</summary>
${opts.stepsNotice ? notice(opts.stepsNotice.text, opts.stepsNotice.tone) : ''}
<form method="post" action="/tasks/${opts.taskId}/steps" class="assume-form">
<label for="steps-text">Steps still to do, one per line (up to ${MAX_EDITED_STEPS}). Done steps stay.</label>
<textarea id="steps-text" name="steps" rows="4" maxlength="2000">${steps.filter((st) => st.state !== 'done').map((st) => st.goal).join('\n')}</textarea>
<button class="sc-btn" type="submit">Update steps</button>
</form>
</details>` : html`<p class="plan-assume" id="plan-assume"${assumptions.length ? '' : raw(' hidden')}>${taskEvents.assumingLine(assumptions)}</p>`}
<div class="plan-ledger" id="plan-ledger"${ledger || progress ? '' : raw(' hidden')}>
${ledger ? html`<p><b>Given:</b> ${ledger.given.length ? ledger.given.join('; ') : 'none'}</p>
<p><b>To find:</b> ${ledger.lookup.length ? ledger.lookup.join('; ') : 'none'}</p>
<p><b>To work out:</b> ${ledger.derive.length ? ledger.derive.join('; ') : 'none'}</p>` : ''}
${progress ? taskEvents.progressRows(progress).map((row) => html`<p class="${row.cls}"><b>${row.label}</b> ${row.value}</p>`) : ''}
</div>
</section>`;
    }

    /**
     * Ask a follow-up: one box under the answer, the follow-ups already asked above it. The new task keeps this question
     * and answer in mind and is checked the same way. It is a plain form: no script needed.
     */
    function followBlock(row, follows, problem) {
        const STATE = { queued: 'Waiting', running: 'Working', verifying: 'Checking', succeeded: 'Done', failed: 'Not finished', cancelled: 'Cancelled' };
        return html`<section class="follow" id="follow-up" aria-labelledby="h-follow">
<h2 id="h-follow"${follows.length ? '' : raw(' class="sr-only"')}>${follows.length ? 'Follow-ups' : 'Ask a follow-up'}</h2>
${follows.length ? html`<ol class="follow-list">${follows.map((f) => html`<li><a href="/tasks/${f.id}">${f.task.length > 120 ? `${f.task.slice(0, 119)}…` : f.task}</a> ${f.unfinished === true ? html`<span class="pill pill-unfinished">Not finished</span>` : html`<span class="pill pill-${f.state}">${STATE[f.state] || f.state}</span>`}</li>`)}</ol>` : ''}
${problem ? html`<p class="notice warn" role="alert">${problem}</p>` : ''}
<form method="post" action="/tasks/${row.id}/follow-up" class="follow-form">
<label for="follow-text" class="sr-only">Ask a follow-up</label>
<textarea id="follow-text" name="task" rows="1" maxlength="20000" required placeholder="Ask a follow-up…"></textarea>
<button class="sc-btn sc-primary" type="submit">Ask</button>
</form>
<p class="follow-hint">It keeps this question and answer in mind, and checks its answer the same way.</p>
</section>`;
    }

    /** The outcome card: the first thing under the task. */
    function outcome(t, row, { acting = false, rerun = { ok: true } } = {}) {
        // Work handed to the person's machine that Actor did not see end: its state first, then what Actor answered.
        if (t.state === 'succeeded' && handoffs.isUnfinished(t.result)) {
            return html`<section class="outcome outcome-wait" role="status"><h2>Not finished</h2><p>${handoffs.words(t.result.handoff)} Actor has stopped following it here.</p><div class="outcome-actions"><a class="sc-btn sc-primary" href="${t.result.handoff.url}" target="_blank" rel="noopener">Follow it on OpenVibe.Codes</a></div></section>${resultBlock(t.result, t)}`;
        }
        if (t.state === 'succeeded') return resultBlock(t.result, t);
        const again = !rerun.ok ? html`<p>${rerun.why}</p>` : html`<form method="post" action="/tasks" class="inline"><input type="hidden" name="task" value="${row.task}"><input type="hidden" name="mode" value="best"><input type="hidden" name="again" value="${row.id}"><button class="sc-btn sc-primary" type="submit">Try again in Best mode</button></form> <a class="sc-btn" href="/#task">New task</a>`;
        if (t.state === 'failed') {
            // An action that may or may not have happened (plan AW-06): the retry waits for the person to say they
            // checked it, so a second payment or message is never one tap away. A stop known to be clear keeps one tap.
            // A skill run whose skill is no longer offered as it was gets no Try again at all, checked or not.
            const retry = rerun.ok && recoveryUnsure(t.error) ? html`<form method="post" action="/tasks" class="retry-check"><input type="hidden" name="task" value="${row.task}"><input type="hidden" name="mode" value="best"><input type="hidden" name="again" value="${row.id}"><label><input type="checkbox" name="checked" value="1" required> I checked what that action did, and I want it asked again</label><button class="sc-btn" type="submit">Try again in Best mode</button></form> <a class="sc-btn" href="/#task">New task</a>` : again;
            return html`<section class="outcome outcome-bad" role="status"><h2>Actor couldn't finish this</h2><p>${friendlyError(t.error)}</p><div class="outcome-actions">${retry}</div>${t.error ? html`<p class="muted small">Code <code>${t.error.code}</code></p>` : ''}</section>`;
        }
        if (t.state === 'cancelled') return html`<section class="outcome" role="status"><h2>Cancelled</h2><p>What was spent before the cancel stays spent.</p><div class="outcome-actions">${again}</div></section>`;
        // The acting card above already says what was stopped; this box keeps only what the person can do here.
        if (t.state === 'needs_you' && acting) return html`<section class="outcome outcome-wait" role="status"><h2>Waiting for you</h2><p>The task keeps its place and its budget while you decide.</p><form method="post" action="/tasks/${row.id}/cancel" class="inline"><button class="sc-btn" type="submit">Cancel</button></form></section>`;
        if (t.state === 'needs_you') return html`<section class="outcome outcome-wait" role="status"><h2>Waiting for you</h2><p>Actor asked one question before spending anything on this task. Answer it above, and the same task continues with your words.</p><form method="post" action="/tasks/${row.id}/cancel" class="inline"><button class="sc-btn" type="submit">Cancel</button></form></section>`;
        return html`<section class="outcome outcome-live" role="status" aria-live="polite"><h2><span class="dot-pulse" aria-hidden="true"></span> <span id="live-state">${STATE_TEXT[t.state]}…</span></h2><p class="muted">This page fills in as the agent works. You can leave and come back: the task keeps running.</p><form method="post" action="/tasks/${row.id}/cancel" class="inline"><button class="sc-btn" type="submit">Cancel</button></form></section>`;
    }

    /** What went wrong, for a person; the code stays visible underneath for anyone who needs it. */
    function friendlyError(err) {
        if (!err) return 'It stopped without saying why.';
        // A stopped task says why it was not continued (stage V2-9, plan AW-06): no saved step, one that does not open,
        // the resume cap, or an action whose result was never recorded. Actor writes these words itself (engine.js).
        if (err.code === 'actor.task.interrupted' && err.detail) return String(err.detail).slice(0, RECOVERY_MAX);
        // An agent that stopped before answering is named with its reason (engine.js): the check sentence would be untrue.
        if (err.code === 'actor.agents.exhausted' && err.detail && !/^No agent finished this task/.test(String(err.detail))) return String(err.detail).slice(0, 600);
        const plain = {
            'actor.agents.exhausted': 'No agent gave an answer that passed its check, so nothing unchecked was shown to you. Trying again in Best mode starts with the strongest agent.',
            'actor.check.unavailable': 'The answer could not be checked, so it was not delivered. Try again in a minute.',
            'actor.task.timeout': 'It ran too long and was stopped.',
            'actor.task.interrupted': 'Actor restarted while this was running. Nothing more was charged; ask again.',
            'actor.acting.unresolved': 'Actor was stopped before an action finished, and no choice came before the task ended, so it was not run again. The action may or may not have happened; check it yourself.',
            'actor.checkpoint.invalid': 'The saved step could not be read, so the task was not run again from the beginning. The action may or may not have happened; check it yourself.',
        };
        return plain[err.code] || err.detail;
    }

    function resultBlock(result, t) {
        const agent = catalog.byId(result.agent);
        const checked = result.checked || {};
        const bytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${Number(n) || 0} B`);
        const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
        const evidence = Array.isArray(result.evidence) ? result.evidence.filter((e) => e && /^E\d{1,3}$/.test(String(e.id))) : [];
        const cited = new Set(Array.isArray(result.citations) ? result.citations.map(String) : []);
        const took = t.finished_at && t.created_at ? Date.parse(t.finished_at) - Date.parse(t.created_at) : NaN;
        const claims = Number(checked.claims) || 0;
        const confMap = claimConfidences(checked);
        const left = Math.max(0, (Number(t.budget && t.budget.per_task_usd) || 0) - (Number(t.cost && t.cost.usd) || 0));
        const canChallenge = t.state === 'succeeded' && left >= 0.0015;
        const ext = (a) => (String(a.name || '').split('.').pop() || a.kind || 'file').slice(0, 5).toUpperCase();
        return html`<section class="outcome outcome-ok answer" aria-labelledby="h-answer"><h2 id="h-answer" class="sr-only">Answer</h2>
<div class="prose">${raw(chipify(markdown(result.answer, { headingOffset: 2 }), evidence, confMap))}</div>
${Array.isArray(result.contested) && result.contested.length ? contestedBlock(result.contested, evidence) : ''}
${artifacts.length ? html`<div class="files"><h3>Files</h3><ul class="file-grid">${artifacts.map((a) => html`<li class="file-card">
<a class="fc-preview" href="${a.url}" rel="nofollow noopener" tabindex="-1" aria-hidden="true">${/^image\/(svg\+xml|png|jpe?g|gif|webp)$/.test(a.mime) ? html`<img src="${a.url}" alt="" loading="lazy">` : html`<span class="fc-ext">${ext(a)}</span>`}</a>
<span class="fc-meta"><a class="fc-name" href="${a.url}" rel="nofollow noopener">${a.name}</a><span class="muted">${a.kind === 'chart' ? 'Chart' : 'File'} · ${bytes(a.size)}</span></span></li>`)}</ul></div>` : ''}
${result.sources && result.sources.length ? html`<div class="sources"><h3>Sources</h3><ul>${result.sources.map((u) => html`<li><a href="${u}" rel="nofollow ugc noopener" target="_blank">${u.replace(/^https?:\/\//, '').slice(0, 90)}</a></li>`)}</ul></div>` : ''}
${evidence.length ? html`<details class="evidence" id="evidence"><summary><span>Evidence</span><span class="muted">${evidence.length} item${evidence.length === 1 ? '' : 's'}: what the tools returned${cited.size ? `, ${cited.size} cited` : ''}</span></summary>
<p class="ev-hint muted small">Challenge runs a counter-evidence search; the estimate is shown first, before it spends anything.</p>
<ol class="ev-list">${evidence.map((e) => {
            const c = confMap.get(String(e.id)) || (claims ? 'unverified' : null);
            return html`<li class="ev-item${cited.has(String(e.id)) ? ' is-cited' : ''}" id="ev-${e.id}">
<p class="ev-head"><b class="ev-n">${String(e.id).slice(1)}</b><span class="ev-tool">${toolLabel(e.tool)}</span>${inputText(e.input) ? html`<span class="ev-input">${inputText(e.input)}</span>` : ''}${c ? html`<span class="ev-conf is-${c}" title="This claim is ${CONF_TEXT[c] || c}">${CONF_TEXT[c] || c}</span>` : ''}${e.at ? html`<time class="ev-at" datetime="${e.at}">${String(e.at).slice(11, 16)} UTC</time>` : ''}</p>
${e.text ? html`<p class="ev-text">${String(e.text).slice(0, 700)}${String(e.text).length > 700 ? '…' : ''}</p>` : ''}
${Array.isArray(e.refs) && e.refs.some((r) => r && r.kind === 'memory') ? html`<div class="ev-mem"><p class="ev-mem-title">Why you believe this</p><ul>${e.refs.filter((r) => r && r.kind === 'memory').slice(0, 8).map((r) => html`<li><a href="/memory#${r.id}">${r.text}</a> <span class="muted">${r.source === 'agent' ? 'your agent suggested it' : 'you wrote it'}${r.source_task && TASK_ID.test(String(r.source_task)) ? html` · from <a href="/tasks/${r.source_task}">this task</a>` : ''}</span></li>`)}</ul></div>` : ''}
${Array.isArray(e.sources) && e.sources.length ? html`<ul class="ev-src">${e.sources.slice(0, 6).map((src) => html`<li><a href="${src.url}" rel="nofollow ugc noopener" target="_blank">${src.title || String(src.url).replace(/^https?:\/\//, '').slice(0, 80)}</a></li>`)}</ul>` : ''}
${e.challenge ? html`<div class="ev-challenge-result"><b>Challenge: ${e.challenge.verdict || 'unclear'}</b>${e.challenge.why ? html` <span>${e.challenge.why}</span>` : ''}${e.challenge.query ? html`<p class="muted small">Looked for: ${e.challenge.query}</p>` : ''}</div>` : ''}
${canChallenge && !e.challenge ? html`<p class="ev-actions"><a class="ev-challenge" href="/tasks/${t.id}/challenge?ev=${e.id}">Challenge this claim</a></p>` : ''}</li>`;
        })}</ol></details>` : ''}
<p class="answer-foot"><span>${agent ? agent.name : result.agent}${result.model ? html` · ${modelName(result.model)}` : ''}</span><span>${t.cost ? usd(t.cost.usd) : '$0'} of ${usd(t.budget.per_task_usd)}</span>${Number.isFinite(took) && took > 0 ? html`<span>took ${ago(took)}</span>` : ''}</p>
</section>`;
    }

    /**
     * How the answer was checked: the claims, how many were grounded, and the model that checked them. It is one of the
     * steps under How it went (plan 62: the answer leads; which model checked it is how it went, not the answer).
     */
    function checkStep(t) {
        if (t.state !== 'succeeded' || !t.result) return '';
        // Plan 258: no tick for an answer no checker read, and no reliability counts without tool results behind them.
        const rel = reliabilityOf(t.result);
        if (!rel.checked) return html`<p class="checked-line is-unchecked" id="check-step"><span>Not checked: shown as it was written.</span></p>`;
        const checked = t.result.checked;
        const claims = Number(checked.claims) || 0;
        const grounded = Math.min(claims, Number(checked.grounded) || 0);
        const by = `${modelName(checked.by)}${checked.cross_family ? ', another model family' : ', the same family'}`;
        const conf = checked.confidence || null;
        const tick = raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>');
        if (!rel.show) return html`<p class="checked-line" id="check-step">${tick}<span>Checked by ${by} · no tool results, so no reliability shown</span></p>`;
        return html`<p class="checked-line" id="check-step">${tick}<span>${claims ? `Checked: ${claims} claim${claims === 1 ? '' : 's'}, ${grounded} grounded` : 'Checked'}${conf ? ` · ${conf.sure || 0} sure · ${conf.likely || 0} likely · ${conf.unverified || 0} unverified${conf.unsure ? ` · ${conf.unsure} unsure` : ''}` : ''} · by ${by}</span></p>`;
    }

    /**
     * Where the sources disagree (stage V2-7b): each contested claim with its sides, the evidence chips behind each,
     * and which side the evidence supports better (or that it cannot be settled), in a calm card under the answer.
     */
    function contestedBlock(list, evidence) {
        const known = new Set((evidence || []).map((e) => String(e.id)));
        const chips = (ids) => ids.filter((id) => known.has(id)).map((id) => html`<a class="ev" href="#ev-${id}" data-ev="${id}" aria-label="Evidence ${id.slice(1)}">${id.slice(1)}</a>`);
        return html`<details class="contested" open><summary>Sources disagree on ${list.length} point${list.length === 1 ? '' : 's'}</summary>
${list.map((c) => html`<div class="ct-item"><p class="ct-claim">${c.claim}</p>
<ul class="ct-sides">${c.sides.map((s, i) => html`<li class="${c.pick === i ? 'is-pick' : ''}"><span class="ct-says">${s.says}</span><span class="evs">${chips(s.evidence)}</span>${c.pick === i ? html`<span class="ct-badge">Better supported</span>` : ''}</li>`)}</ul>
<p class="ct-why">${c.pick == null ? 'The evidence cannot settle it. ' : ''}${c.reason}</p></div>`)}
</details>`;
    }

    /**
     * The events grouped by agent: an attempt starts with the plan or hand-off event that names its agent. A text event
     * marked as an error right after a failed check is the answer that check refused; any other error text is the agent
     * stopping.
     */
    function attemptsOf(events) {
        const out = [];
        let cur = null;
        let lastCheckFailed = false;
        for (const e of events) {
            if (e.kind !== 'output') continue;
            if ((e.step === 'plan' || e.step === 'handoff') && e.agent && !(e.step === 'plan' && taskEvents.plan(e.text))) {
                cur = { agent: e.agent, why: e.text, steps: [], refused: null, check: null, stopped: null };
                out.push(cur);
                lastCheckFailed = false;
                continue;
            }
            if (!cur) continue;
            if (e.step === 'check') { cur.check = e; lastCheckFailed = !!e.is_error; continue; }
            if (e.step === 'text' && e.is_error && lastCheckFailed) { cur.refused = e.text; continue; }
            if (e.step === 'text' && e.is_error) { cur.stopped = e.text; continue; }
            cur.steps.push(e);
        }
        return out;
    }

    function attemptBlock(a, i) {
        const agent = catalog.byId(a.agent);
        // Plan 258: a "Not checked" step (the checker could not run) is neither passed nor refused: no green dot, no "passed".
        const outcome = a.check ? taskEvents.checkOutcome(a.check) : null;
        const outcomeBadge = outcome === 'failed' ? badge('answer refused', 'bad') : outcome === 'unchecked' ? badge('not checked') : outcome ? badge('passed', 'ok') : a.stopped ? badge('stopped', 'warn') : '';
        return html`<section class="attempt" data-agent="${a.agent}">
<header class="attempt-head"><span class="attempt-n">${i + 1}</span><b>${agent ? agent.name : a.agent}</b>${outcomeBadge}</header>
<ol class="tl">${a.steps.map(stepItem)}
${a.stopped ? html`<li class="tl-item tl-err"><span class="tl-k">Stopped</span><span class="tl-v">${a.stopped}</span></li>` : ''}
${a.check ? html`<li class="tl-item ${outcome === 'failed' ? 'tl-err' : outcome === 'unchecked' ? 'tl-unchecked' : 'tl-ok'}"><span class="tl-k">Check</span><span class="tl-v">${String(a.check.text || '').replace(/^(Checked|Check failed)( by \w+( \(same family\))?)?: ?/, '')}</span></li>` : ''}
</ol>
${a.refused ? html`<details class="refused"><summary>See the answer that didn't pass</summary><div class="prose">${raw(markdown(a.refused, { headingOffset: 3 }))}</div></details>` : ''}
</section>`;
    }

    // A step's links to the person's own desk on OpenVibe Link (Desks plan D4: Watch, Take over) are made clickable;
    // every other address in a step stays text (a model writes steps too, and its links are never vouched for).
    const botPages = String((config.services && config.services.botPublicUrl) || 'https://openvibe.bot').replace(/\/+$/, '');
    const linkPages = String((config.services && config.services.linkPublicUrl) || 'https://openvibe.link').replace(/\/+$/, '');
    const deskLink = new RegExp(`${linkPages.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/machines/dev_[0-9A-HJKMNP-TV-Z]{26}/screen(?:\\?desk=[a-z0-9-]{1,40})?`, 'g');
    function withDeskLinks(text) {
        const t = String(text || '');
        const parts = [];
        let last = 0;
        for (const m of t.matchAll(deskLink)) {
            parts.push(t.slice(last, m.index), html`<a href="${m[0]}" rel="noopener">${/[?]desk=/.test(m[0]) ? 'your agent\'s desk' : 'the screen'}</a>`);
            last = m.index + m[0].length;
        }
        parts.push(t.slice(last));
        return parts;
    }

    function stepItem(e) {
        if (e.step === 'plan') { const p = taskEvents.plan(e.text); return html`<li class="tl-item tl-plan"><span class="tl-k">Plan</span><span class="tl-v">${p ? taskEvents.planLine(p) : e.text}</span></li>`; }
        if (e.step === 'question') return html`<li class="tl-item tl-q"><span class="tl-k">Asked</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'answer') return html`<li class="tl-item tl-answer"><span class="tl-k">You said</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'resume') return html`<li class="tl-item tl-resume"><span class="tl-k">Resumed</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'fork') return html`<li class="tl-item tl-fork"><span class="tl-k">Forked</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'answer_room') return html`<li class="tl-item tl-say${e.answered ? '' : ' tl-err'}"><span class="tl-k">${e.answered ? 'More room' : 'No answer'}</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'escalation') return html`<li class="tl-item tl-esc"><span class="tl-k">Escalated</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'challenge') return html`<li class="tl-item tl-challenge"><span class="tl-k">Challenged</span><span class="tl-v">${e.text}</span></li>`;
        if (e.step === 'tool_call') return html`<li class="tl-item tl-tool"><span class="tl-k">Used</span><span class="tl-v"><code>${e.tool}</code> ${e.input || ''}</span></li>`;
        if (e.step === 'tool_result') return html`<li class="tl-item tl-result${e.is_error ? ' tl-err' : ''}"><span class="tl-k">Got</span><span class="tl-v"><span class="muted">${(e.text || '').slice(0, 220)}</span></span></li>`;
        if (/^Needs you: /.test(e.text || '')) return html`<li class="tl-item tl-needs"><span class="tl-k">Needs you</span><span class="tl-v">${withDeskLinks(String(e.text).replace(/^Needs you: /, ''))}</span></li>`;
        return html`<li class="tl-item tl-say"><span class="tl-k">Note</span><span class="tl-v">${withDeskLinks(e.text)}</span></li>`;
    }

    function explanationBlock(explanation) {
        return html`<details class="why"><summary>Why this agent</summary>
${explanation.map((p, i) => html`<h3>${i ? `Hand-off ${i}` : 'First choice'}: ${p.selected ? (catalog.byId(p.selected) || {}).name || p.selected : 'no agent'} <span class="muted small">(${p.objective})</span></h3>
${table(['Agent', 'Could take it', 'Estimated cost', 'Why not'], (p.candidates || []).map((c) => [(catalog.byId(c.id) || {}).name || c.id, c.eligible ? 'yes' : 'no', c.estimated_cost_usd != null ? `~${usd(c.estimated_cost_usd)}` : '—', c.excluded_because || (c.id === p.selected ? 'picked' : '')]))}`)}
</details>`;
    }

    r.post('/tasks/:id/cancel', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A cancel must come from openvibe.actor itself.');
        const row = await store.getTask(s, req.params.id);
        if (row && row.requester === requesterOf(req)) await engine.cancel(row.id, requesterOf(req));
        return res.redirect(303, `/tasks/${req.params.id}`);
    });

    /** Remove a chat or task from your own lists, and put it back (store.hideConversation: every turn of it). Nothing is refunded or undone. */
    const listHref = (req, extra) => { const show = TASK_FILTERS.some((f) => f[0] === (req.body || {}).show && f[0] !== 'all') ? req.body.show : null; const q = new URLSearchParams({ ...(show ? { show } : {}), ...extra }).toString(); return `/tasks${q ? `?${q}` : ''}`; };
    for (const [action, hide] of [['remove', true], ['restore', false]]) {
        r.post(`/tasks/:id/${action}`, require('express').urlencoded({ extended: false, limit: '1kb' }), async (req, res) => {
            res.set('Cache-Control', cache.htmlHeaders({ private: true }));
            if (!signedIn(req) || !TASK_ID.test(req.params.id)) return res.redirect(303, '/tasks');
            if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('This must come from openvibe.actor itself.');
            const out = await store.hideConversation(s, requesterOf(req), req.params.id, hide);
            return res.redirect(303, listHref(req, out === 'ok' && hide ? { removed: req.params.id } : out === 'busy' ? { busy: '1' } : {}));
        });
    }

    // ── The agents ───────────────────────────────────────────
    // 2026-11-21 (the owner's phone: "improve this for mobile especially … make it more modular … choose different models
    // or harnesses … less wordy … more user friendly and intuitive … make agnostic"): the ways a task can be worked
    // (server/engines, the same list the chat's chooser uses), every model on OpenVibe.Exchange (its live list), the
    // harnesses, the modes and the check, in that order, each a line or a tap. No model or maker is named as Actor's own.
    const exchangeModelsUrl = config.services && config.services.exchangeModelsUrl;
    const exchangeModels = ctx.exchangeModels || (exchangeModelsUrl && !config.drill ? require('./exchange-models').createExchangeModels({ url: exchangeModelsUrl }) : { summary: async () => null });
    const glyphs = require('openvibe-shared/glyphs');
    const engines = require('../engines');
    const HARNESS_NAME = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', gemini: 'Gemini CLI', muse: 'Muse', 'codebuddy-code': 'CodeBuddy', qwen: 'Qwen Code', goose: 'Goose', aider: 'Aider' };
    const WAY = {
        agent: { glyph: 'robot', href: '/chat?way=agent', name: 'Actor\'s agent', line: 'Plans, searches, uses tools, then checks its answer.', chips: ['Any model', 'Web search', 'OpenVibe tools', 'Your computers'] },
        model: { glyph: 'chat', href: '/chat?way=model', name: 'One model', line: 'One quick answer from the model you pick. No tools.', chips: ['Any model', 'Fastest', 'Cheapest'] },
        decisions: { glyph: 'scale', href: '/chat?way=decisions', name: 'Decisions', line: 'Yes or no, pick one, or rate it, with how sure it is.', chips: ['Probabilities', 'One pass'] },
        harness: { glyph: 'code', href: '/chat?agent=codes', name: 'A coding harness', line: 'Writes and changes code on your own computer, through OpenVibe.Codes.', chips: null },
        'openai-agent': { glyph: 'globe', href: '/chat?way=openai-agent', name: 'OpenAI\'s agent', line: 'OpenAI\'s own agent with its web search.', chips: ['Web search'] },
        'open-model': { glyph: 'lock', href: '/chat?way=open-model', name: 'Private', line: 'A model on OpenVibe\'s own server. Nothing leaves OpenVibe.', chips: ['Private'] },
    };
    const icon = (name, size = 22) => raw(glyphs.svg(name, { size }));
    // The agent systems (the home's rows, /api/v1/agent-systems) each open the way they are.
    const ANCHORS = { agent: ['openvibe-runtime'], 'openai-agent': ['openai-agent'], 'open-model': ['open-model'], harness: ['codes'] };
    async function agentsPage(signedIn = false) {
        const byId = new Map(catalog.list(config).map((a) => [a.id, a]));
        const up = (kind) => (kind === 'openai-agent' ? byId.get('openai-agent') : kind === 'open-model' ? byId.get('open-model') : kind === 'harness' ? byId.get('codes') : null);
        const models = await exchangeModels.summary().catch(() => null);
        const ways = engines.ENGINES.filter((e) => WAY[e.kind]).map((e) => {
            const w = WAY[e.kind];
            const a = up(e.kind);
            const off = a && !a.available;
            const chips = e.kind === 'harness' ? engines.HARNESSES.map((h) => HARNESS_NAME[h] || h) : w.chips || [];
            const inner = html`<span class="aw-ic">${icon(w.glyph)}</span><span class="aw-t"><b>${w.name}</b><small>${w.line}</small>${chips.length ? html`<span class="aw-chips">${chips.map((c) => html`<span>${c}</span>`)}</span>` : ''}${off ? html`<em class="aw-off">Not running here now</em>` : ''}</span>${off ? '' : html`<span class="aw-go">${icon('chevron', 18)}</span>`}`;
            const anchors = (ANCHORS[e.kind] || []).map((id) => html`<span class="aw-anchor" id="${id}"></span>`);
            return html`<li class="aw-way${off ? ' is-off' : ''}" id="way-${e.kind}">${anchors}${off ? html`<div class="aw-row">${inner}</div>` : html`<a class="aw-row" href="${w.href}">${inner}</a>`}</li>`;
        });
        const exch = 'https://openvibe.exchange/models';
        return {
            agent: true, index: true, cache: PUBLIC_CACHE,
            title: 'Who does the work',
            description: 'How OpenVibe.Actor works a task: its own agent, one model, Decisions, a coding harness or a private model, on any model on OpenVibe.Exchange, and how every answer is checked.',
            crumbs: [{ label: 'Agents' }],
            body: html`<header class="aw-hero"><h1>Who does the work</h1>
<p class="aw-lede">Pick how Actor works on a task, and with which model. Any model on OpenVibe.Exchange, any coding harness.</p>
<div class="aw-cta"><a class="aw-btn is-primary" href="/chat">${icon('chat', 20)}<span>${signedIn ? "Open the chat" : "Sign in to chat"}</span></a><a class="aw-btn" href="/compare">${icon('scale', 20)}<span>Compare them</span></a></div></header>
<section class="aw-sec" aria-labelledby="aw-ways"><h2 id="aw-ways">Ways to work</h2>
<ul class="aw-ways">${ways}</ul>
<p class="aw-note">${icon('link', 18)}<span>Outside agents that speak A2A join too: <a href="/connections">connect one</a>.</span></p></section>
<section class="aw-sec" aria-labelledby="aw-models"><h2 id="aw-models">Models</h2>
<div class="aw-models">${models ? html`<p class="aw-big"><b>${models.count.toLocaleString('en-US')}</b> models from every major maker, on <b>${models.providers}</b> providers, priced live on <a href="${exch}">OpenVibe.Exchange</a>.</p>
<ul class="aw-makers">${models.makers.map((m) => html`<li><a href="${exch}?q=${encodeURIComponent(m.q)}"><span>${m.name}</span><small>${m.n}</small></a></li>`)}</ul>` : html`<p class="aw-big">Every model on <a href="${exch}">OpenVibe.Exchange</a>, priced live.</p>`}
<div class="aw-cta"><a class="aw-btn" href="/chat?way=model">${icon('chat', 20)}<span>Pick one in the chat</span></a><a class="aw-btn" href="/chat/settings">${icon('key', 20)}<span>Use your own key</span></a></div></div></section>
<section class="aw-sec" aria-labelledby="aw-modes"><h2 id="aw-modes">Modes</h2>
<ul class="aw-modes">${MODES.map((m) => html`<li id="mode-${m}"><b>${MODE_LABEL[m]}</b><span>${MODE_TEXT[m]}</span></li>`)}</ul></section>
<section class="aw-sec aw-trust" aria-label="Checks and privacy">
<div class="aw-card" id="check">${icon('check', 22)}<div><b>Every answer is checked</b><p>Before you see it, another model reads the answer against the task and what the tools found. In Private, OpenVibe's own model checks it.</p></div></div>
<div class="aw-card" id="trust">${icon('lock', 22)}<div><b>Where your words go</b><p>To the model that works on the task, named on every answer. Private keeps them on OpenVibe's own hardware.</p></div></div>
</section>
<p class="aw-foot">For apps: <a href="/docs">the API</a> · <a href="/api/v1/agent-systems"><code>GET /api/v1/agent-systems</code></a></p>`,
        };
    }
    r.get('/agents', async (req, res) => page(req, res, await agentsPage(signedIn(req))));

    // ── The API reference ────────────────────────────────────
    function docsPage() {
        const b = config.baseUrl;
        const create = `curl -s ${b}/api/v1/tasks \\
  -H "authorization: Bearer $TOKEN" \\
  -H 'content-type: application/json' \\
  -d '{"task":"Is the TLS certificate of example.com valid, and when does it expire?","mode":"cheapest"}'

# 201 { "id": "tsk_…", "state": "queued", "progress": { "stream_url": "…/events" }, … }`;
        const watch = `curl -N ${b}/api/v1/tasks/tsk_…/events -H "authorization: Bearer $TOKEN"

id: 3
event: output
data: {"task_id":"tsk_…","seq":3,"kind":"output","agent":"openvibe-runtime","step":"tool_call","tool":"run_tool","input":"ssl {\\"target\\":\\"example.com\\"}"}`;
        return {
            agent: true, index: true, cache: PUBLIC_CACHE,
            title: 'API',
            description: 'The OpenVibe.Actor API: create a task, watch it live over server-sent events, read the result with its cost and explanation, cancel it; list the agents and dry-run the router.',
            crumbs: [{ label: 'API' }],
            body: html`<h1>The API</h1>
<p>Everything the site does is this API. Tasks are <a href="https://openvibe.services/docs/contracts/platform.task@1"><code>platform.task@1</code></a>; the contracts and capabilities are in <a href="https://github.com/OpenVibers/OpenVibe.Contracts">OpenVibe.Contracts</a>.</p>
<h2 id="auth">Who can call it</h2>
<ul><li><strong>A person</strong>: their OpenVibe Network token as <code>Authorization: Bearer</code> (or this site's sign-in). Tasks are theirs and use their free tier.</li>
<li><strong>An app or agent</strong>: a Network token for audience <code>openvibe.actor</code> with the <code>actor.task.*</code> capability the route needs, granted on <a href="https://openvibe.services">OpenVibe.Services</a>. Tasks belong to the app's project.</li>
<li><strong>Anyone</strong>: <code>GET /api/v1/agents</code> (with no person: the catalog), <code>GET /api/v1/agent-systems</code>, <code>GET /api/v1/agents/presets</code>, <code>POST /api/v1/route</code>, the skills registry (<code>GET /api/v1/skills</code>, <code>GET /api/v1/skills/:id</code>) and the live stats (<code>GET /api/v1/stats/tools</code>, <code>GET /api/v1/stats/models</code>) need no token.</li></ul>
${table(['Route', 'Capability', 'What it does'], [
                [html`<code>POST /api/v1/tasks</code>`, html`<code>actor.task.create</code>`, html`Create a task: <code>{ task, mode?, budget?: { per_task_usd, per_day_usd }, agent?, agent_id?, level?, idempotency_key?, webhooks?: [{ url, events, secret_ref? }] }</code>. <code>agent</code> pins an agent system; <code>agent_id</code> names one of the person's contacts (default Vibe) and <code>level</code> is the thread's own level. Answers 201 with the task (queued); with webhooks, also its <code>webhook_secret</code>, this once, unless every webhook names a project secret (<a href="#webhooks">webhooks</a>).`],
                [html`<code>GET /api/v1/tasks/:id</code>`, html`<code>actor.task.read</code>`, html`The task: state, result, cost, explanation, error. While it runs on a desk of its own, <code>desk</code> (<code>url</code>: the person's page to watch it live and take it over; <code>kind</code>: <code>browser</code> or <code>desktop</code>); while it waits for its person to do a step there, <code>needs_you</code> (<code>what</code>, <code>url</code>).`],
                [html`<code>GET /api/v1/tasks/:id/events</code>`, html`<code>actor.task.read</code>`, html`Server-sent events (<code>actor.task-event@2</code>): <code>state</code>, <code>output</code> (each step; a tool result that made a file or chart carries <code>artifacts</code>, and a step names its assignment node in <code>assignment_id</code>), <code>end</code>. Resumes with <code>Last-Event-ID</code>.`],
                [html`<code>GET /api/v1/tasks/:id/trace</code>`, html`<code>actor.task.read</code>`, html`The span numbers and names only: each model, tool, check, judge and sub-agent call with its kind, name, tier, family, start, ms, cost, tokens, ok, error code and loop step, plus model cost, tool cost and time. Another person gets the same 404 as a task that does not exist.`],
                [html`<code>GET /tasks/:id/files/:artifact</code>`, html`<code>the task's own page</code>`, html`A file or chart the task made, out of Actor's own database and private to the person who asked: their own page opens it, another person gets the same 404 as a task that does not exist.`],
                [html`<code>POST /api/v1/tasks/:id/cancel</code>`, html`<code>actor.task.create</code>`, 'Stop it. What was spent stays spent.'],
                [html`<code>GET /api/v1/tasks</code>`, html`<code>actor.task.list</code>`, html`Your tasks, newest first; <code>?limit=</code>, <code>?before=</code> (the <code>next</code> cursor).`],
                [html`<code>GET /api/v1/assignments/:id</code>`, html`<code>actor.assignment.read</code>`, html`One node of your delegated-work tree and its children (<code>actor.assignment-tree@1</code>, each node <code>actor.assignment@1</code>): origin, mode, reply, agent, task, level and effective level, the root's budget, state and times. Another person gets 404.`],
                [html`<code>POST /api/v1/assignments/:id/cancel</code>`, html`<code>actor.assignment.cancel</code>`, html`Cancel that node and every node below it; the tasks still running under the tree are stopped. Answers the node and the nodes it cancelled (<code>actor.assignment-cancel-result@1</code>). Another person gets 404.`],
                [html`<code>GET /api/v1/agents</code>`, 'public / person', html`With no person: the agent systems, what each can do, its price and whether it works now (<code>actor.agent-list-result@2</code>). With a person: their own agent contacts, Vibe first (<code>actor.agent-list@1</code>).`],
                [html`<code>GET /api/v1/agent-systems</code>`, 'public', 'The agent systems even when signed in (the explicit catalog path).'],
                [html`<code>GET /api/v1/agents/presets</code>`, 'public', 'The four presets a create can copy: Researcher, Inbox, Studio editor and Party host.'],
                [html`<code>POST /api/v1/agents</code>, <code>GET/PATCH/DELETE /api/v1/agents/:id</code>, <code>PUT /api/v1/agents/:id/level</code>`, html`<code>actor.agent.manage</code> (the person)`, html`A person's agent contacts (<code>actor.agent@1</code>): create from a preset or with <code>{ name, face?, voice?, model?, computer?, apps?, memory?, level? }</code>, read, change, delete (Vibe answers 409 <code>actor.agent.vibe</code>) and set the level with <code>{ level }</code> (<code>actor.level-change@1</code>). The default is <code>ask</code>; money, passwords, deletions and sending to a new recipient always ask.`],
                [html`<code>POST /api/v1/route</code>`, 'public', html`<code>{ task, mode? }</code> answers which agent would take it and why, for every candidate. Nothing runs and nothing is charged.`],
                [html`<code>GET /api/v1/stats/tools</code>, <code>GET /api/v1/stats/models</code>`, 'public', html`Live per-tool and per-model numbers over the last 7 days: <code>{ name, n, successRate, p50ms, p90ms, meanCostUsd, lastFailureAt }</code>. Names and numbers only, and only rows with <code>n >= 20</code>, so no one person's use shows.`],
                [html`<code>GET /api/v1/skills</code>, <code>GET /api/v1/skills/:id</code>`, 'public', html`The skills registry (<a href="/skills">the catalogue</a>): one listing per skill (<code>actor.skill-listing@1</code>, or <code>@2</code> with the Media id and sha256 of each code resource) with the document as published, the publisher the registry vouches for, the scan's state and its findings, and the curator's state. A skill is a document anybody may read; a sandbox skill's code runs on a machine that declared the skill runner, never on Actor's server.`],
                [html`<code>POST /api/v1/me/agents/:id/skills</code>, <code>DELETE /api/v1/me/agents/:id/skills/:listingId</code>`, html`<code>actor.agent.manage</code> (the person)`, html`Install a skill on one of your own agents, or take it back. Installing grants nothing: the agent's level and your approvals still decide every step. A flagged skill needs <code>{ read_findings: true }</code>; a failed one never installs.`],
            ])}
${raw(showcase.code({ title: 'Create a task, then watch it', samples: [{ label: 'Create', lang: 'bash', code: create }, { label: 'Watch', lang: 'bash', code: watch }] }))}
<h2 id="webhooks">Webhooks</h2>
<p>Give a task up to 8 HTTPS endpoints and the state changes each wants (<code>queued</code>, <code>running</code>, <code>verifying</code>, <code>succeeded</code>, <code>failed</code>, <code>cancelled</code>). Actor POSTs <a href="https://openvibe.services/docs/contracts/actor.task-webhook@1"><code>actor.task-webhook@1</code></a> to each: <code>{ type: "actor.task.state", delivery_id, state, task }</code>, with the task as it was at that moment.</p>
<ul><li><strong>Signed per task.</strong> The answer that creates the task carries <code>webhook_secret</code>, and nothing else ever shows it. Each delivery has <code>X-OpenVibe-Timestamp</code> and <code>X-OpenVibe-Signature-V2</code>, exactly like an OpenVibe.Events delivery, so <code>verifyDeliveryV2(rawBody, headers, secret)</code> from <code>openvibe-sdk/events</code> checks it (and the five-minute window).</li>
<li><strong>Or with your project's secret.</strong> A project's app or agent may name a project secret instead (<code>secret_ref</code>): grant it to <code>actor</code> for signing on <a href="https://openvibe.services/projects">openvibe.services</a>, and OpenVibe.Network signs each delivery with it in the same headers. Actor never sees the value, and you verify with your own secret.</li>
<li><strong>Retried.</strong> A 2xx answer is delivered. 410 Gone ends it. Anything else is retried after 10 s, 1 min, 5 min, 30 min, 2 h, 6 h and 12 h. <code>delivery_id</code> (also <code>X-OpenVibe-Delivery-Id</code>) is the same on every attempt: dedupe on it.</li>
<li><strong>Public endpoints only.</strong> HTTPS on port 443 or 8443, no credentials in the URL, and only public addresses, checked when the task is created and again when each delivery is sent. Redirects are not followed.</li></ul>
<h2 id="limits">Limits and money</h2>
<p>The free tier: ${tier.tasksPerDay} tasks a day, up to ${usd(tier.perTaskUsd)} a task and ${usd(tier.perDayUsd)} a day (<a href="/limits.json">limits.json</a>). A budget above the tier is refused (<code>actor.budget.over_tier</code>), never lowered. A task whose cheapest capable agent would cost more than its budget fails before running (<code>actor.budget.exceeded</code>). <code>cost.usd</code> is what each model call and web search really cost at the <a href="/agents">published prices</a>.</p>
<h2 id="errors">Errors</h2>
<p>Every refusal is RFC 9457 <code>application/problem+json</code> with a stable <code>code</code>. A task that fails says why in <code>error</code>:</p>
${table(['Code', 'Meaning'], [
                [html`<code>actor.task.invalid</code>`, 'The request does not match actor.task-create-request@1.'],
                [html`<code>actor.webhook.refused</code>`, 'A webhook URL Actor will not deliver to: not HTTPS on 443/8443, credentials in it, or not a public address.'],
                [html`<code>actor.budget.over_tier</code>`, 'The budget is above what the free tier allows.'],
                [html`<code>actor.allowance.exhausted</code> / <code>actor.budget.day_spent</code>`, 'Today\'s free tasks or budget are used; Retry-After says when it resets.'],
                [html`<code>actor.capacity.spent</code>`, 'Actor\'s free capacity for everyone is used up for today.'],
                [html`<code>actor.budget.exceeded</code>`, 'The task could not be done within its budget.'],
                [html`<code>actor.no_agent</code>`, 'No agent that can do this kind of task is available (the detail says which and why).'],
                [html`<code>actor.agents.exhausted</code>`, 'Every agent that could do it failed or gave an answer that failed its check.'],
                [html`<code>actor.check.unavailable</code>`, 'The answer could not be checked, so it was not delivered.'],
                [html`<code>actor.task.timeout</code> / <code>actor.task.interrupted</code>`, 'It ran too long, or Actor restarted while it ran.'],
            ])}`,
        };
    }
    r.get('/docs', (req, res) => page(req, res, docsPage()));

    // ── Limits and the update log ────────────────────────────
    r.get('/limits.json', (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ maxAge: 300 }));
        res.json({ service: 'actor', free_tier: { tasks_per_day: tier.tasksPerDay, per_task_usd: tier.perTaskUsd, per_day_usd: tier.perDayUsd }, task_timeout_seconds: Math.round(config.taskTimeoutMs / 1000), retention_days: store.RETENTION_DAYS });
    });
    const updatesPage = () => ({ agent: true, index: true, cache: PUBLIC_CACHE, title: 'What shipped on OpenVibe.Actor', body: raw(frame.updatesBody({ service: 'actor', siteName: 'OpenVibe.Actor' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`) });
    r.get('/updates', (req, res) => page(req, res, updatesPage()));

    // ── Discovery: robots.txt, sitemap.xml, llms.txt, llms-full.txt ──
    r.use(createDiscoveryRoutes(ctx));

    // The public pages the agent layer's Markdown twins (server/agent-pages.js) render with the same builders.
    // A task page is behind a person's token and is deliberately absent.
    r.publicViews = { home: homePage, agents: agentsPage, docs: docsPage, updates: updatesPage };

    return r;
}

module.exports = { createPageRoutes, MODE_TEXT, chipify, toolLabel, inputText, modelName, msText, usd };
