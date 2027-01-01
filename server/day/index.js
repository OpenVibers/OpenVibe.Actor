'use strict';

const crypto = require('crypto');
const { LANES, LOCAL, DESK } = require('./lanes');
// The attached-session machine shape the actual handoff accepts (agents/computers.js isSession): run:ses_ + 26 Crockford chars.
const OPEN_VIBE_SESSION = /^run:ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const tasks = require('../tasks/store');
const { createTask } = require('../tasks/create');
const { createTeams } = require('./teams');
const waitStore = require('../waits/store');
const agentCard = require('../notify/agent-card');
const actions = require('../agents/actions');
const { clean } = require('../agent-ui/redact');
const { WATCHING } = require('../runtime/watching');
const limits = require('./limit-today');
const SCREEN_ASK = 'Complete this step yourself on the Actor’s screen. Do not send credentials or codes in an answer.';
const APPROVAL_ASK = 'An action is waiting for your approval.';
const plain = (x, n = 2000) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
// What a result was looking at, by name: the page title (a post names itself), the file, the window. The sources
// ride the output event (ui_sources); only the name is kept, as display text for the owner's own Now card.
const namedLooking = (e) => {
    // The result's own watching name first (file, window, page): it rides apart from URL citations, which a
    // file or window name is not. A citation title is the fallback; a bare address is stripped to origin+path.
    // It rides the run's own event under a symbol key only (runtime/watching.js), so it never comes from a stored event.
    const w = e && e[WATCHING];
    const wl = w && typeof w.label === 'string' ? plain(w.label, 300) : '';
    if (wl) return wl;
    const s = e && Array.isArray(e.ui_sources) ? e.ui_sources[0] : null;
    if (!s) return '';
    const title = plain(s.title, 300);
    if (title) return title;
    // No title: the address, without credentials, query or fragment — those carry tokens and are never the name.
    if (typeof s.url !== 'string') return '';
    try {
        const u = new URL(s.url);
        return /^https?:$/.test(u.protocol) ? plain(`${u.origin}${u.pathname}`, 300) : '';
    } catch { return ''; }
};
// Journal writes are serialized per task; random ULID suffixes alone don't order two writes in one millisecond.
function journalId(id, previous) {
    if (!previous || id > previous) return id;
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    for (let i = previous.length - 1; i >= 4; i--) {
        const digit = alphabet.indexOf(previous[i]);
        if (digit < alphabet.length - 1) return previous.slice(0, i) + alphabet[digit + 1] + '0'.repeat(previous.length - i - 1);
    }
    return id;
}
const LOOKING_TEXT = { read_page: 'Reading a page.', search_web: 'Looking for useful information.',
    search_openvibe: 'Looking for useful information.', computer_read: 'Reading a file.',
    computer_browser: 'Looking at the browser.', computer_screen: 'Looked at the screen.' };
// A stored journal thumbnail that is a picture (an artifact), not only a capture's hash.
const pictured = (t) => Boolean(t && typeof t === 'object' && (t.media_id || t.url));
// What Run's reply must say for a sign-in Ask's screen step to count as done (AW-02): a save says it saved, and a
// hand-back names the Actor as the screen's holder. An empty, partial or other reply is not taken as done.
const CONFIRMED = {
    save: (out) => !!(out && out.saved === true),
    back: (out) => !!(out && out.lease && out.lease.holder && out.lease.holder.kind === 'ai' && out.lease.holder.subject === 'svc:actor'),
};
// What a person is told about the screen of a sign-in Ask they answered, by what became of it.
const SCREEN_NOTES = {
    closed: 'That screen had already closed, so nothing on it was saved and your Actor did not take it back.',
    saved: 'Your sign-in on that screen was saved, but the screen closed before your Actor could take it back.',
    unsure: 'That screen closed while your sign-in was being saved, so it may not have been kept, and your Actor did not take the screen back.',
};
// How much of the wake event's data the woken run reads (runtime/loop.js clips the JSON there), and how much of each
// earlier answer is given when there is room after the latest.
const WAKE_ROOM = 2000;
const EARLIER_CHARS = 150;
// One answered Ask as the woken run sees it. A text longer than `room` is cut there and says so (text_cut).
// A sign-in or an approval gives neither its asked text nor an answer text: those can hold raw step arguments or a credential.
const guardedAsk = (r) => Boolean(r.session_id) || r.kind === 'approve_action';
const answerText = (r) => !guardedAsk(r) && r.answered.text ? clean(String(r.answered.text)) : '';
function askEntry(r, room) {
    const full = answerText(r);
    const shown = full.slice(0, room);
    return { id: r.id, kind: r.session_id ? 'sign_in' : r.kind, ...(!guardedAsk(r) ? { asked: plain(clean(r.text), 200) } : {}), decision: r.answered.decision,
        ...(r.answered.screen ? { screen: r.answered.screen } : {}), ...(r.answered.note ? { note: r.answered.note } : {}),
        ...(full ? { text: shown } : {}), ...(shown.length < full.length ? { text_cut: { shown: shown.length, of: full.length } } : {}) };
}
// The latest answer with as much of its text as fits the run's room on its own, and what was cut ({ shown, of }) or null.
function latestView(r) {
    const full = answerText(r);
    const fits = (n) => JSON.stringify({ latest: askEntry(r, n), earlier: [] }).length <= WAKE_ROOM;
    let lo = 0;
    let hi = full.length;
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1; }
    const view = askEntry(r, lo);
    return { view, cut: view.text_cut || null };
}
const fail = (text, status = 422) => { throw Object.assign(new Error(text), { status, code: 'actor.day.invalid' }); };
const date = (ms) => new Date(ms).toISOString();
const dayOf = (ms) => date(ms).slice(0, 10);
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
function budget(v, fallback, floor = false) {
    if (!object(v)) fail('Choose a daily money and minutes limit.');
    const out = { ...fallback, ...v };
    const keys = floor ? ['usd', 'minutes', 'balance_floor_usd'] : ['usd', 'minutes'];
    // The Actor's own limits may also cap how many assignments it starts a day; null (the default) sets no count.
    if (Object.keys(v).some((k) => !keys.includes(k) && !(floor && k === 'runs'))) fail('Unknown budget field.');
    for (const k of keys) if (!Number.isFinite(out[k]) || out[k] < 0 || out[k] > (k === 'minutes' ? 1440 : 1000)) fail('Use non-negative money and minutes limits.');
    if (floor && out.runs != null && (!Number.isInteger(out.runs) || out.runs < 0 || out.runs > 500)) fail('Use a whole number of assignments a day, up to 500, or no limit.');
    if (floor && out.runs == null) delete out.runs;
    return out;
}
function safeAnswer(answered, protectedAsk) {
    if (!answered) return null;
    // The screen's outcome and its note are the server's own words (SCREEN_NOTES), never the person's.
    return { at: answered.at, decision: answered.decision, ...(!protectedAsk && answered.text ? { text: clean(answered.text) } : {}),
        ...(answered.screen ? { screen: answered.screen } : {}), ...(answered.note ? { note: answered.note } : {}) };
}
function askView(r) {
    const signIn = Boolean(r.session_id);
    const approval = r.kind === 'approve_action';
    const evidence = approval ? actions.dayEvidence(r.evidence) : null;
    return { id: r.id, actor: r.actor_id, goal: r.goal_id, kind: signIn ? 'sign_in' : r.kind,
        text: signIn ? SCREEN_ASK : approval ? evidence?.label || APPROVAL_ASK : clean(r.text),
        options: signIn ? ['Done'] : approval ? ['Approve', 'Decline'] : clean(r.options),
        evidence, screen_url: signIn ? '/you?screen=1' : null, created: r.created_at,
        answered: safeAnswer(r.answered, signIn || approval) };
}
function fingerprint(name, input) {
    const stable = (v) => Array.isArray(v) ? v.map(stable) : object(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
    return crypto.createHash('sha256').update(JSON.stringify([name, stable(input)])).digest('hex');
}

/** The face id of an avatar kept in Actor (`{ face: 'fac_…', url: '/faces/fac_…' }`), or null. */
function wornFace(avatar) {
    if (!avatar || typeof avatar !== 'object' || Array.isArray(avatar)) return null;
    const keys = Object.keys(avatar).sort().join();
    if (keys !== 'face,url' || !/^fac_[0-9A-Za-z]{10,40}$/.test(String(avatar.face)) || avatar.url !== `/faces/${avatar.face}`) return null;
    return avatar.face;
}

function createDay(ctx) {
    const { s, config, engine, waits, notifier, models, checkpoints } = ctx;
    const get = (owner) => s.db.maybe('SELECT * FROM actors WHERE owner = $1', [owner]);
    const run = (id) => s.db.maybe(`SELECT r.*, a.enabled, a.computer, COALESCE(g.brain_override,a.brain) AS brain, a.caps, g.lane, g.asks_before
        FROM actor_day_runs r JOIN actors a ON a.id = r.actor_id JOIN actor_day_goals g ON g.id = r.goal_id WHERE r.task_id = $1`, [id]);
    function signedIn(owner) {
        if (!/^user:usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner)) fail('Sign in to your own account.', 401);
    }
    async function ensure(owner) {
        signedIn(owner);
        // A new Actor wears the face its first agent already has (faces.use writes the Actor's row only when there is one).
        await s.db.query(`INSERT INTO actors (id,owner,next_due_at,created_at,updated_at,avatar)
            VALUES ($1,$2,$3,$3,$3,(SELECT jsonb_build_object('face', substring(g.face from 6), 'url', '/faces/' || substring(g.face from 6))
                FROM actor_agents g WHERE g.owner = $2 AND g.is_vibe = true AND g.face ~ '^face:fac_[0-9A-Za-z]{10,40}$' ORDER BY g.created_at LIMIT 1))
            ON CONFLICT (owner) DO NOTHING`, [s.newId('act'), owner, s.iso()]);
        return get(owner);
    }
    async function update(owner, body) {
        const a = await ensure(owner);
        if (!object(body) || Object.keys(body).some((k) => !['name', 'avatar', 'brain', 'computer', 'caps', 'adult_opt_in'].includes(k))) fail('Choose a name, picture, brain, computer or daily limits.');
        const next = { ...a, ...body };
        if (typeof next.name !== 'string' || !next.name.trim() || next.name.length > 80) fail('Give your Actor a name of up to 80 characters.');
        // A face is a Media picture, or (11-15, the owner: edit your Actor in the menu itself) a drawn face: one of the
        // menu's shapes in a hue of the person's choosing ({ blob: { hue: 0..359, shape } }).
        const SHAPES = ['round', 'squircle', 'drop', 'leaf', 'pebble'];
        const drawn = object(next.avatar) && Object.keys(next.avatar).join() === 'blob' && object(next.avatar.blob)
            && Number.isInteger(next.avatar.blob.hue) && next.avatar.blob.hue >= 0 && next.avatar.blob.hue <= 359 && SHAPES.includes(next.avatar.blob.shape)
            && Object.keys(next.avatar.blob).every((k) => k === 'hue' || k === 'shape');
        // A picture the Actor wears (PUT /api/v1/agents/actor/face writes { face, url }) stays while the rest changes (11-16:
        // every other setting failed with "Choose a Media picture" once a face was on). A new one is chosen through that
        // route, which checks it is yours; PATCH only keeps the one on.
        const keeps = wornFace(next.avatar) && JSON.stringify(next.avatar) === JSON.stringify(a.avatar);
        if (next.avatar !== null && !drawn && !keeps && (!object(next.avatar) || Object.keys(next.avatar).join() !== 'media_id' || !/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(next.avatar.media_id))) fail('Choose a Media picture, or use your own picture.');
        if (typeof next.adult_opt_in !== 'boolean') fail('Choose whether to show adult models.');
        if (!['auto', 'openvibe', 'own:node', ...require('../runtime/model-prefs').OWN_PROVIDERS.map(p => 'own:' + p)].includes(next.brain)) {
            const entries = models.aiCatalog ? await models.aiCatalog() : null;
            if (!entries || !entries.some((m) => m.id === next.brain && m.availability !== 'unavailable' && (next.adult_opt_in || !/uncensored|18\+/i.test(JSON.stringify(m))))) fail('Choose an available model from the catalogue.');
        }
        const pc = next.computer;
        if (!object(pc) || !['none', 'link', 'openvibe'].includes(pc.kind) || Object.keys(pc).some((k) => !['kind', 'machine_id'].includes(k))) fail('Choose no computer, your Link computer, or an OpenVibe computer.');
        if (pc.kind === 'link' && !/^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(pc.machine_id)) fail('Choose your Link computer.');
        if (pc.kind !== 'link' && pc.machine_id != null) fail('Only a Link computer has a machine id.');
        next.caps = budget(next.caps, a.caps, true);
        // Limit edits apply between runs; pause first to stop a running slice immediately.
        return s.tx(async () => {
            const locked = await s.db.maybe('SELECT * FROM actors WHERE owner = $1 FOR UPDATE', [owner]);
            if (locked.active_task && Object.keys(body).some(k => ['computer', 'caps'].includes(k))) fail('Pause your Actor before changing its settings.', 409);
            const latest = { ...locked, ...body, caps: budget(body.caps || locked.caps, locked.caps, true) };
            // New saved limits end a raise for today: a lower limit holds at once.
            const saved = await s.db.maybe(`UPDATE actors SET name=$2,avatar=$3::jsonb,brain=$4,computer=$5::jsonb,caps=$6::jsonb,updated_at=$7,adult_opt_in=$8,
                limit_today=CASE WHEN $9 THEN NULL ELSE limit_today END WHERE owner=$1 RETURNING *`,
                [owner, latest.name.trim(), JSON.stringify(latest.avatar), latest.brain, JSON.stringify(latest.computer), JSON.stringify(latest.caps), s.iso(), next.adult_opt_in, Object.prototype.hasOwnProperty.call(body, 'caps')]);
            // Your Actor is your first agent (the owner, 11-15): its name is that agent's name too.
            // A picture chosen here replaces a kept face on your first agent too (it is your Actor): the strip and the card agree.
            if (saved && Object.prototype.hasOwnProperty.call(body, 'avatar') && !wornFace(latest.avatar)) await s.db.query(`UPDATE actor_agents
                SET face = CASE WHEN preset IS NOT NULL THEN 'preset:' || preset ELSE 'preset:agent' END, updated_at = $2
                WHERE owner = $1 AND is_vibe AND face LIKE 'face:%'`, [owner, s.iso()]);
            if (saved && latest.name.trim() !== locked.name) await s.db.query('UPDATE actor_agents SET name=$2, updated_at=$3 WHERE owner=$1 AND is_vibe', [owner, latest.name.trim(), s.iso()]);
            return saved;
        });
    }
    const goals = (owner) => s.db.many('SELECT * FROM actor_day_goals WHERE owner=$1 AND deleted_at IS NULL ORDER BY next_due_at,id', [owner]);
    // The order the Actor takes its goals in: those asked for with "Do it now" first, in the order they were asked (their
    // next_due_at is the time of the ask), then the rest by when they are due. pick starts the first that may start; the
    // page's "Next" line, the goal "Do it now" means when it names none, and the queued notice read the same order.
    const queue = (list) => [...list.filter((x) => x.do_now), ...list.filter((x) => !x.do_now)];
    async function saveGoal(owner, body, id = null) {
        const a = await ensure(owner);
        const old = id ? await s.db.maybe('SELECT * FROM actor_day_goals WHERE id=$1 AND owner=$2 AND deleted_at IS NULL', [id, owner]) : null;
        if (id && !old) fail('Goal not found.', 404);
        if (!object(body) || Object.keys(body).some((k) => !['text', 'lane', 'budget', 'asks_before', 'enabled', 'every_minutes', 'next_due_at', 'schedule', 'brain_override'].includes(k))) fail('Unknown goal field.');
        const v = { enabled: true, every_minutes: 1440, next_due_at: s.iso(), ...(old || {}), ...body };
        if (!LANES[v.lane]) fail('Choose a goal lane.');
        if (typeof v.text !== 'string' || !v.text.trim() || v.text.length > 4000) fail('Describe your goal in up to 4000 characters.');
        v.budget = budget(body.budget || v.budget || LANES[v.lane].budget, old ? old.budget : LANES[v.lane].budget);
        v.asks_before = body.asks_before || (old && old.lane === v.lane ? old.asks_before : LANES[v.lane].asks_before);
        if (!Array.isArray(v.asks_before) || v.asks_before.length > 20 || v.asks_before.some((x) => typeof x !== 'string' || !x.trim() || x.length > 100)) fail('Use a short list of things to ask you before doing.');
        if (typeof v.enabled !== 'boolean' || !Number.isInteger(v.every_minutes) || v.every_minutes < 5 || v.every_minutes > 525600 || !Number.isFinite(Date.parse(v.next_due_at))) fail('Choose a valid schedule, at least five minutes apart.');
        if (!require('./schedule').valid(v.schedule)) fail('Choose valid days, hours and a time zone.');
        if (v.brain_override != null && typeof v.brain_override !== 'string') fail('Choose a model.');
        if (v.brain_override && !['auto', 'openvibe', 'own:node', ...require('../runtime/model-prefs').OWN_PROVIDERS.map(p => 'own:' + p)].includes(v.brain_override)) {
            const choices = models.aiCatalog ? await models.aiCatalog() || [] : [];
            if (!choices.some(m => m.id === v.brain_override && m.availability !== 'unavailable' && (a.adult_opt_in || !/uncensored|18\+/i.test(JSON.stringify(m))))) fail('Choose an available model.');
        }

        // A goal asked for with "Do it now" stays queued through an edit of its words or budget, but leaves the queue when
        // it is switched off or on, or given a new due time: its next_due_at is then a schedule, not its place in the
        // queue, and a later ask must never be put behind it.
        const doNow = Boolean(old && old.do_now && old.enabled && v.enabled && !Object.prototype.hasOwnProperty.call(body, 'next_due_at'));
        return s.tx(async () => {
            const current = await s.db.maybe('SELECT * FROM actors WHERE id=$1 FOR UPDATE', [a.id]);
            const active = current.active_task ? await run(current.active_task) : null;
            if (active && active.goal_id === id && Object.keys(body).some(k => k !== 'brain_override')) fail('Pause your Actor before changing its active goal.', 409);
            const saved = await s.db.maybe(`INSERT INTO actor_day_goals (id,actor_id,owner,text,lane,budget,asks_before,enabled,every_minutes,next_due_at,created_at,updated_at,do_now)
            VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$11,$12)
            ON CONFLICT (id) DO UPDATE SET text=EXCLUDED.text,lane=EXCLUDED.lane,budget=EXCLUDED.budget,asks_before=EXCLUDED.asks_before,
                enabled=EXCLUDED.enabled,every_minutes=EXCLUDED.every_minutes,next_due_at=EXCLUDED.next_due_at,updated_at=EXCLUDED.updated_at,do_now=EXCLUDED.do_now RETURNING *`,
        [id || s.newId('agl'), a.id, owner, v.text.trim(), v.lane, JSON.stringify(v.budget), JSON.stringify(v.asks_before), v.enabled, v.every_minutes, date(Date.parse(v.next_due_at)), old ? old.created_at : s.iso(), doNow]);
            return s.db.maybe('UPDATE actor_day_goals SET schedule=$2::jsonb,brain_override=$3 WHERE id=$1 RETURNING *', [saved.id, JSON.stringify(v.schedule || null), v.brain_override || null]);
        });
    }
    async function switchRunModel(owner, taskId, model) {
        if (!config.a4ModelSwitch) fail('Model switching during a run is not enabled yet.', 404);
        const value = String(model == null ? '' : model).trim();
        if (value.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/.test(value)) fail('Choose an available model.');
        const runRow = await s.db.maybe(`SELECT r.*,a.adult_opt_in FROM actor_day_runs r JOIN actors a ON a.id=r.actor_id
            JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1 AND r.owner=$2 AND t.state IN ('queued','running')`, [taskId, owner]);
        if (!runRow) fail('That run is no longer active.', 409);
        let selected = value;
        let unavailable = false;
        // Both Link labels are accepted at every entry point; active steps dispatch under AI's own label.
        if (selected === 'own:node') selected = 'own:link';
        const known = ['auto', 'openvibe', ...require('../runtime/model-prefs').OWN_PROVIDERS.map(p => 'own:' + p)];
        if (!known.includes(selected)) {
            const entries = models.aiCatalog ? await models.aiCatalog() || [] : [];
            const entry = entries.find(m => m.id === selected && m.availability !== 'unavailable' && (runRow.adult_opt_in || !/uncensored|18\\+/i.test(JSON.stringify(m))));
            if (!entry) unavailable = true;
            if (entry && (entry.tool_calls === false || entry.capabilities?.tools === false)) fail('That model cannot use the tools this task needs. Choose a model that supports tools.');
        }
        if (unavailable) fail('Choose an available model from your account’s list.');
        return s.tx(async () => {
            const latest = await s.db.maybe(`SELECT r.model_override,t.state FROM actor_day_runs r JOIN tasks t ON t.id=r.task_id
                WHERE r.task_id=$1 AND r.owner=$2 FOR UPDATE OF r,t`, [taskId, owner]);
            if (!latest || !['queued','running'].includes(latest.state)) fail('That run is no longer active.', 409);
            const switches = await s.db.maybe('SELECT model_switches FROM actor_day_runs WHERE task_id=$1', [taskId]);
            const history = Array.isArray(switches.model_switches) ? switches.model_switches : [];
            const record = { model: selected, at: s.iso(), effective: 'next_step' };
            await s.db.query('UPDATE actor_day_runs SET model_override=$2,model_switches=$3::jsonb WHERE task_id=$1', [taskId, selected, JSON.stringify([...history, record].slice(-100))]);
            await addUsage(runRow, dayOf(Date.parse(record.at)), 0, 0, { switches: 1 });
            return { task_id: taskId, model: selected, effective: 'next_step', switched_at: record.at };
        });
    }
    async function removeGoal(owner, id) {
        const g = await s.db.maybe('UPDATE actor_day_goals SET enabled=false,deleted_at=$3 WHERE id=$1 AND owner=$2 AND deleted_at IS NULL RETURNING *', [id, owner, s.iso()]);
        if (!g) fail('Goal not found.', 404);
        const a = await get(owner);
        if (a.active_task) {
            const r = await run(a.active_task);
            if (r && r.goal_id === id) await engine.cancel(a.active_task, owner);
        }
        return { deleted: true };
    }
    // The part of an open run's working stretch that falls in today (UTC), up to what it reserved: what segmentEnd will
    // book to today when the stretch ends. The page (minutesToday) and "Do it now" (usage `besides`) both count this, so
    // a stretch begun before midnight never counts its yesterday part against today's limit.
    function openToday(r) {
        if (!r.segment_at) return 0;
        const at = s.now(), begin = new Date(r.segment_at).getTime(), midnight = Date.parse(dayOf(at));
        const end = begin + Math.max(0, Math.min(at - begin, Number(r.reserved_ms) - Number(r.active_ms)));
        return Math.max(0, end - Math.max(begin, midnight));
    }
    // `besides` names an open run counted by what it has used (its spend is booked as it happens; its minutes are the
    // open stretch since midnight, openToday), not by what it may still use: a reservation is not a used-up limit.
    async function usage(actorId, goalId = null, besides = null) {
        const actual = await s.db.maybe(`SELECT COALESCE(sum(usd),0) AS usd,COALESCE(sum(active_ms),0) AS ms
            FROM actor_day_usage WHERE actor_id=$1 AND day=$2 AND ($3::text IS NULL OR goal_id=$3)`, [actorId, dayOf(s.now()), goalId]);
        const rows = await s.db.many(`SELECT r.*,t.cost_usd FROM actor_day_runs r JOIN tasks t ON t.id=r.task_id
            WHERE r.actor_id=$1 AND r.finished_at IS NULL AND ($2::text IS NULL OR r.goal_id=$2)`, [actorId, goalId]);
        return rows.reduce((v, r) => {
            const left = Math.max(0, Number(r.reserved_ms) - Number(r.active_ms));
            const used = r.task_id !== besides ? null : openToday(r);
            return { usd: v.usd + (used == null ? Math.max(0, Number(r.reserved_usd) - Number(r.cost_usd)) : 0),
                minutes: v.minutes + (used == null ? left : used) / 60000, cost_usd: v.cost_usd };
        }, { usd: Number(actual.usd), minutes: Number(actual.ms) / 60000, cost_usd: Number(actual.usd) });
    }
    // Assignments started today (UTC), finished or not: the count a `caps.runs` limit is checked against.
    const runsToday = async (actorId) => Number((await s.db.maybe('SELECT count(*)::int AS n FROM actor_day_runs WHERE actor_id=$1 AND day=$2',
        [actorId, dayOf(s.now())])).n);
    // Active minutes today (UTC), as the page shows them: what is booked, plus the open stretch of a run that is working
    // now (its part since midnight, up to what it reserved), so an open /you is current during a run and after midnight.
    async function minutesToday(actorId) {
        const booked = await s.db.maybe('SELECT COALESCE(sum(active_ms),0) AS ms FROM actor_day_usage WHERE actor_id=$1 AND day=$2', [actorId, dayOf(s.now())]);
        const open = await s.db.many('SELECT segment_at,reserved_ms,active_ms FROM actor_day_runs WHERE actor_id=$1 AND finished_at IS NULL AND segment_at IS NOT NULL', [actorId]);
        return (Number(booked.ms) + open.reduce((n, r) => n + openToday(r), 0)) / 60000;
    }
    // The daily ledger: spend and active time on the UTC day they happened, and (0098) each run's start and each
    // model switch on its own day, kept when the task is pruned so the scorecard's counts stay with its spend.
    async function addUsage(r, day, usd, ms, { runs = 0, switches = 0 } = {}) {
        await s.db.query(`INSERT INTO actor_day_usage (actor_id,goal_id,owner,day,usd,active_ms,runs,model_switches) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT (goal_id,day) DO UPDATE SET usd=actor_day_usage.usd+EXCLUDED.usd,active_ms=actor_day_usage.active_ms+EXCLUDED.active_ms,
                runs=actor_day_usage.runs+EXCLUDED.runs,model_switches=actor_day_usage.model_switches+EXCLUDED.model_switches`,
        [r.actor_id, r.goal_id, r.owner, day, usd, ms, runs, switches]);
    }
    async function recordSpend(taskId, usd) {
        const r = await run(taskId);
        if (r) await addUsage(r, dayOf(s.now()), usd, 0);
    }
    async function journal(r, text, extra = {}) {
        return s.tx(async () => {
            // The same lock covers look selection, optional file creation and cost, even across workers.
            const locked = await s.db.maybe('SELECT task_id FROM actor_day_runs WHERE task_id=$1 FOR UPDATE', [r.task_id]);
            if (!locked) return null;
            const totals = await s.db.maybe(`SELECT t.cost_usd,
                (SELECT COALESCE(sum(j.cost_usd),0) FROM actor_day_journal j WHERE j.task_id=t.id) AS recorded
                FROM tasks t WHERE t.id=$1`, [r.task_id]);
            if (!totals) return null;
            const cost = Math.max(0, Number(extra.cost_usd == null ? totals.cost_usd : extra.cost_usd) - Number(totals.recorded));
            const label = extra.looking_at ?? null; // empty is a successful unnamed screen, not an unrelated step
            // A screen capture is known by its bytes' hash (kept beside its picture). A genuine repeat is the latest look
            // again: the same step, the same name (or the same lack of one) and, for a capture, the same picture. An
            // unnamed capture never folds into a named row (that would bring the old name back), and a capture without
            // a hash, or a different picture of the same window, is a step of its own.
            const capture = typeof extra.capture === 'string' && extra.capture ? extra.capture.slice(0, 64) : null;
            const latest = label !== null ? await s.db.maybe('SELECT id,text,looking_at,thumbnail FROM actor_day_journal WHERE task_id=$1 AND looking_at IS NOT NULL ORDER BY id DESC LIMIT 1', [r.task_id]) : null;
            const latestCapture = latest && latest.thumbnail && typeof latest.thumbnail === 'object' ? latest.thumbnail.capture || null : null;
            const repeated = Boolean(latest && latest.text === plain(text) && latest.looking_at === label
                && latestCapture === capture && (label !== '' || capture));
            let thumbnail = null;
            // Reuse the row, not an old picture as a result of this capture. If the last save failed, a repeat can fill it.
            if (extra.saveThumbnail && (!repeated || !pictured(latest.thumbnail))) {
                // An insert that fails must not abort the journal transaction or discard the metered answer.
                thumbnail = await s.tx(extra.saveThumbnail).catch(() => null);
            }
            const kept = capture ? { ...(thumbnail || {}), capture } : thumbnail;
            if (repeated) {
                if (thumbnail || cost) await s.db.query(
                    'UPDATE actor_day_journal SET thumbnail=COALESCE($2::jsonb,thumbnail),cost_usd=cost_usd+$3 WHERE id=$1',
                    [latest.id, thumbnail ? JSON.stringify(kept) : null, cost]);
                return thumbnail;
            }
            const prior = await s.db.maybe('SELECT id FROM actor_day_journal WHERE task_id=$1 ORDER BY id DESC LIMIT 1', [r.task_id]);
            await s.db.query(`INSERT INTO actor_day_journal (id,actor_id,goal_id,owner,task_id,text,looking_at,thumbnail,cost_usd,created_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)`, [journalId(s.newId('ajr'), prior?.id), r.actor_id, r.goal_id, r.owner, r.task_id,
                plain(text), label, JSON.stringify(kept), cost, s.iso()]);
            return thumbnail;
        });
    }
    // A page limit from the wire must be a whole number: a fractional LIMIT errors in PostgreSQL
    // only once it reaches the database, so refuse it here with the person's other 422s.
    const pageLimit = (limit) => {
        if (limit === undefined || limit === null || limit === '') return 30;
        const n = Number(limit);
        if (!Number.isInteger(n) || n < 1) fail('limit must be a whole number between 1 and 100.');
        return Math.min(100, n);
    };
    // A row's capture hash is for dedupe only: a reader gets the picture, or no thumbnail at all. Text and names are
    // redacted on the way out, so a token that reached a progress line or a title is never shown.
    const journalPage = (owner, before = '', limit = 30) => s.db.many(`SELECT j.*,(SELECT r.model_switches FROM actor_day_runs r WHERE r.task_id=j.task_id) AS model_switches
        FROM actor_day_journal j WHERE j.owner=$1 AND ($2='' OR j.id<$2) ORDER BY j.id DESC LIMIT $3`,
        [owner, before, pageLimit(limit)]).then((rows) => rows.map((row) => {
        const j = { ...row, text: clean(row.text), looking_at: clean(row.looking_at) };
        if (!j.thumbnail || typeof j.thumbnail !== 'object' || !('capture' in j.thumbnail)) return j;
        const { capture, ...picture } = j.thumbnail;
        return { ...j, thumbnail: pictured(picture) ? picture : null };
    }));
    // The complete receipt ledger (A8): one row per journalled task, joining what the journal
    // recorded step by step with the task's measured cost and state and the run's model switches.
    // Owner-scoped like the journal; another person's tasks never appear.
    // Pruning a task SETs NULL on its journal rows (0055), folding every pruned task into one
    // null-ID group that DESC ordering puts first and ends cursor pagination before live
    // receipts; a pruned task's spend stays in the journal sums, its receipt does not appear.
    const receipts = (owner, before = '', limit = 30) => s.db.many(`SELECT j.task_id AS id, max(j.goal_id) AS goal_id,
        COALESCE(sum(j.cost_usd),0) AS recorded_usd, count(*) AS journal_rows, max(j.created_at) AS last_at,
        (SELECT t.cost_usd FROM tasks t WHERE t.id=j.task_id) AS estimated_usd,
        (SELECT t.state FROM tasks t WHERE t.id=j.task_id) AS state,
        (SELECT r.model_switches FROM actor_day_runs r WHERE r.task_id=j.task_id) AS model_switches
        FROM actor_day_journal j WHERE j.owner=$1 AND j.task_id IS NOT NULL AND ($2='' OR j.task_id<$2)
        GROUP BY j.task_id ORDER BY j.task_id DESC LIMIT $3`,
        [owner, before, pageLimit(limit)]);
    // Scorecard (A8): the owner's rollup over the last `days` UTC days, today included. Money, runs and switches come
    // from the daily ledger (actor_day_usage): spend is on the UTC day it was charged (recordSpend), never the day a
    // later journal row happened to carry it, and pruning a task keeps its run and switches counted beside its spend.
    // The journal (kept too: pruning only clears its task_id) gives the row count; an active day is one with a charge,
    // active time, a run, a switch or a journal row.
    // Runs and switches pruned before the counts existed (0098) left their spend but no count: an actor that existed at
    // that upgrade has `counts_from`, and a window starting before it reports `counts_complete: false` (its tasks and
    // switches are a lower bound), never zero counts passed off as complete beside the spend.
    async function scorecard(owner, days = 30) {
        const span = Math.min(365, Math.max(1, Math.trunc(Number(days)) || 30));
        const from = dayOf(s.now() - (span - 1) * 86400000);
        const actor = await s.db.maybe('SELECT counts_from FROM actors WHERE owner=$1', [owner]);
        const countsFrom = (actor && actor.counts_from) || null;
        const ledger = await s.db.maybe(`SELECT COALESCE(sum(usd),0) AS usd, COALESCE(sum(runs),0) AS runs,
            COALESCE(sum(model_switches),0) AS switches FROM actor_day_usage WHERE owner=$1 AND day>=$2`, [owner, from]);
        const rows = await s.db.maybe(`SELECT count(*) AS n FROM actor_day_journal WHERE owner=$1 AND created_at>=$2`, [owner, from + 'T00:00:00.000Z']);
        const active = await s.db.maybe(`SELECT count(*) AS n FROM (
            SELECT day FROM actor_day_usage WHERE owner=$1 AND day>=$2 AND (usd>0 OR active_ms>0 OR runs>0 OR model_switches>0)
            UNION SELECT left(created_at,10) FROM actor_day_journal WHERE owner=$1 AND created_at>=$3) d`, [owner, from, from + 'T00:00:00.000Z']);
        return { owner, days: span, from, tasks: Number(ledger.runs || 0), journal_rows: Number(rows.n || 0),
            recorded_usd: Number(ledger.usd || 0), model_switches: Number(ledger.switches || 0), active_days: Number(active.n || 0),
            counts_complete: !countsFrom || from >= countsFrom, counts_from: countsFrom };
    }
    async function now(owner) {
        const a = await ensure(owner);
        const recent = await journalPage(owner, '', 3);
        const pending = await asks(owner);
        const looking = a.active_task ? await s.db.maybe('SELECT looking_at FROM actor_day_journal WHERE task_id=$1 AND looking_at IS NOT NULL ORDER BY id DESC LIMIT 1', [a.active_task]) : null;
        const next = queue(await goals(owner)).find((g) => g.enabled);
        // The picture by its full address (11-16): the menu shows your Actor on every site, so a face kept here
        // (PUT /api/v1/agents/actor/face) is named with this host.
        const face = wornFace(a.avatar);
        const avatarUrl = face ? `${String((config && config.baseUrl) || '').replace(/\/+$/, '')}/faces/${face}` : null;
        const stop = await limitStop(a);
        return { ...a, avatar: a.avatar || { person: owner.slice(5) }, avatar_url: avatarUrl, now: {
            current_step: pending.length ? pending[0].text : stop ? `Stopped by today’s ${stop.limit === 'usd' ? 'money' : 'minutes'} limit.` : a.status === 'working' && recent[0] ? recent[0].text : a.enabled ? 'Resting until the next goal is due.' : 'Paused',
            looking_at: clean(looking?.looking_at || null), last_three_steps: recent,
            next: next ? { goal: next.id, text: next.text, at: next.next_due_at } : null,
            cost_today: (await usage(a.id)).cost_usd, minutes_today: await minutesToday(a.id), runs_today: await runsToday(a.id),
            caps_today: limits.capsToday(a, dayOf(s.now())), limit_stop: stop }, asks: pending };
    }
    async function setEnabled(owner, enabled) {
        await ensure(owner);
        if (enabled && (!checkpoints || !checkpoints.enabled)) fail('Your Actor cannot save its place yet. Ask the site owner to enable saved runs.', 503);
        const a = await s.db.maybe(`UPDATE actors SET enabled=$2,status=$3,next_due_at=$4,updated_at=$4 WHERE owner=$1 RETURNING *`, [owner, enabled, enabled ? 'resting' : 'paused', s.iso()]);
        if (!enabled && a.active_task) await engine.cancel(a.active_task, owner);
        return now(owner);
    }
    async function tell(owner, text, attachments = []) {
        const a = await ensure(owner);
        if (typeof text !== 'string' || !text.trim() || text.length > 4000) fail('Write a message of up to 4000 characters.');
        if (!Array.isArray(attachments) || attachments.length > 5 || attachments.some(f => !f || typeof f.name !== 'string' || f.name.length > 120 || typeof f.text !== 'string' || f.text.length > 8000)) fail('Attach up to five small text files.');
        const message = await s.db.maybe(`INSERT INTO actor_day_messages (id,actor_id,owner,text,created_at,attachments) VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
            [s.newId('ams'), a.id, owner, text.trim(), s.iso(), JSON.stringify(attachments)]);
        // Kept until a run claims it, including while the Actor is off or waiting on an answer.
        return message;
    }
    /**
     * Take a message back before your Actor reads it (plan 55, the queue on /you). Only an unread one: the delete and a
     * run's claim (stepMessages, startOne) lock the same row, so whichever comes first wins and the other sees it.
     */
    async function unqueue(owner, id) {
        const gone = await s.db.maybe('DELETE FROM actor_day_messages WHERE id=$1 AND owner=$2 AND task_id IS NULL AND read_at IS NULL RETURNING id', [String(id || ''), owner]);
        if (gone) return { removed: gone.id };
        const read = await s.db.maybe('SELECT id FROM actor_day_messages WHERE id=$1 AND owner=$2', [String(id || ''), owner]);
        if (read) throw Object.assign(new Error('Your Actor has already read this, so it cannot be removed.'), { status: 409, code: 'actor.day.message_read' });
        throw Object.assign(new Error('That message is no longer waiting.'), { status: 404, code: 'actor.day.message_not_found' });
    }
    // What today's limits leave the Actor, and the first one that stops it (`stop`: usd, minutes, runs or balance), so
    // "Do it now" can say why it cannot start instead of quietly doing nothing.
    // `besides` (the run it is on) is counted by what it used, for "Do it now" asked while it works: what that run does
    // not use comes back when it ends, so only what is really used up refuses the next assignment.
    // `caps` are today's limits (plan 250): the saved ones, or one the person raised for today; the limit Ask passes the
    // raise it would offer, to see whether that alone lets a goal start.
    async function room(a, besides = null, caps = limits.capsToday(a, dayOf(s.now()))) {
        const used = await usage(a.id, null, besides);
        const balance = await tasks.spendToday(s, a.owner);
        const held = besides ? await s.db.maybe('SELECT budget_task FROM tasks WHERE id=$1 AND state = ANY($2)', [besides, tasks.OPEN]) : null;
        const reserved = Math.max(0, balance.reserved - (held ? Number(held.budget_task) : 0));
        const available = Math.max(0, config.allowance.perDayUsd - balance.usd - reserved - a.caps.balance_floor_usd);
        const usd = Math.min(caps.usd - used.usd, available, config.allowance.perTaskUsd);
        const minutes = caps.minutes - used.minutes;
        const runs = caps.runs != null ? await runsToday(a.id) : null;
        // Rechecked under the Actor's lock before the task is written, so two ticks cannot both take the last one.
        const stop = caps.usd - used.usd <= 0.000001 ? 'usd' : minutes < 1 / 6 ? 'minutes'
            : runs != null && runs >= caps.runs ? 'runs' : usd <= 0.000001 ? 'balance' : null;
        return { usd, minutes, runs, used, stop, caps };
    }
    async function pick(a, caps) {
        const { usd, minutes, stop } = await room(a, null, caps);
        if (stop) return null;
        // A goal asked for with "Do it now" comes first, so it is the next assignment, as the page says.
        for (const g of queue(await goals(a.owner))) {
            if (!g.enabled || g.next_due_at > s.iso() || (!g.do_now && !require('./schedule').open(g.schedule, s.now()))) continue;
            const spent = await usage(a.id, g.id);
            const money = Math.min(usd, g.budget.usd - spent.usd);
            const time = Math.min(minutes, g.budget.minutes - spent.minutes, config.taskTimeoutMs / 60000);
            if (money > 0.000001 && time >= 1 / 6) return { goal: g, usd: money, ms: Math.floor(time * 60000) };
        }
        return null;
    }
    // Task creation's other gates (tasks/create.js), the same rules: the day's task count, and the operator's ceiling over
    // everyone with what open tasks may still spend. Only the limit Ask reads them, so it never offers a raise these would
    // refuse; a run they refuse anyway is refused by task creation, which says why ("Do it now" shows its words).
    async function creatable(a, usd) {
        const balance = await tasks.spendToday(s, a.owner);
        if (balance.tasks >= config.allowance.tasksPerDay) return false;
        const everyone = await tasks.spendToday(s, '*');
        if (everyone.usd >= config.spendCapUsdPerDay) return false;
        const open = await s.db.maybe('SELECT COALESCE(sum(budget_task), 0) AS reserved FROM tasks WHERE state = ANY($1)', [tasks.OPEN]);
        return usd <= config.spendCapUsdPerDay - everyone.usd - Number(open.reserved) + 1e-9;
    }
    // Plan item 250: the Actor's own daily limit is what keeps a due goal from starting, and raising it would start one.
    // Not when the account's allowance, its floor, the day's task count, the operator's ceiling, a goal's own budget or the
    // schedule stops it: raising would not help.
    async function limitStop(a) {
        if (!a || !a.enabled || a.active_task || config.drill || !checkpoints || !checkpoints.enabled) return null;
        const day = dayOf(s.now());
        const caps = limits.capsToday(a, day);
        const use = await usage(a.id);
        const limit = limits.used(caps, use);
        const o = limit && limits.offer(a, day, limit);
        if (!o) return null;
        // Would a goal start with the offered raise alone, every other limit as it is today (the other one, the day's count
        // of assignments)? If one of them is used up too, this raise starts nothing, so it is not offered. Nor when task
        // creation would refuse the run it starts.
        const chosen = await pick(a, { ...caps, [limit]: o.to });
        if (!chosen || !(await creatable(a, chosen.usd))) return null;
        // The Ask is for this UTC day: an answer is bound to it, so it never raises another day's limit.
        return { ...o, day, used: limit === 'usd' ? Math.round(use.usd * 100) / 100 : Math.round(use.minutes) };
    }
    async function answerLimit(owner, body) {
        await ensure(owner);
        const keys = object(body) ? Object.keys(body) : [];
        if (!keys.length || keys.some((k) => !['limit', 'decision', 'to', 'day', 'actor'].includes(k)) || !limits.LIMITS.includes(body.limit)
            || !['raise', 'not_now'].includes(body.decision) || (body.decision === 'raise' && !Number.isFinite(body.to))
            || typeof body.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)
            || typeof body.actor !== 'string' || !body.actor || body.actor.length > 64) fail('Choose a limit and whether to raise it for today.');
        await s.tx(async () => {
            // Task creation's locks first, in its order (the day's spend rows, then the Actor): the raise and the run it
            // starts commit together, or neither does.
            await tasks.lockSpendToday(s, owner);
            const a = await s.db.maybe('SELECT * FROM actors WHERE owner=$1 FOR UPDATE', [owner]);
            // The Ask the person saw was for one Actor: a page left open while the browser switched accounts never raises
            // the next account's limit.
            if (body.actor !== a.id) fail('That Ask was for another account’s Actor. Look at your own limits again.', 409);
            // The Ask the person saw was for one UTC day; an answer to it never counts on another.
            if (body.day !== dayOf(s.now())) fail('That Ask was for another day. Look at today’s limits again.', 409);
            const stop = await limitStop(a);
            if (!stop || stop.limit !== body.limit) fail('That limit is not what stops your Actor now.', 409);
            // The person agrees to the amount they saw; anything else changed under them.
            if (body.decision === 'raise' && body.to !== stop.to) fail('That limit changed. Look at it again before you raise it.', 409);
            const next = limits.answer(a, stop.day, body.limit, body.decision, stop.to);
            await s.db.query('UPDATE actors SET limit_today=$2::jsonb,updated_at=$3 WHERE id=$1', [a.id, JSON.stringify(next), s.iso()]);
            if (body.decision !== 'raise') return;
            // A raise is kept only with the run it starts: when task creation refuses it, the raise is undone with it.
            const started = await startOne(await s.db.maybe('SELECT * FROM actors WHERE id=$1', [a.id]));
            if (!started) fail('Your Actor could not start with that raise, so your limit stays as it was.', 409);
        });
        return now(owner);
    }
    // `why.detail` is set when a refusal from the task layer, not a limit, kept the assignment from starting.
    async function startOne(a, why = {}) {
        const chosen = await pick(a);
        if (!chosen) return null;
        const g = chosen.goal;
        const messages = await s.db.many('SELECT id,text,attachments FROM actor_day_messages WHERE actor_id=$1 AND task_id IS NULL AND read_at IS NULL ORDER BY created_at, id LIMIT 20', [a.id]);
        const recent = await journalPage(a.owner, '', 5);
        const prompt = `Work on this standing goal: ${g.text}\nLane: ${g.lane}. Ask before: ${g.asks_before.join(', ') || 'read-only work'}.
Use ask_person when the person must answer or do something. Actions require exact approval; never work around an Ask. Keep credentials and raw desk arguments out of progress notes and requests for the person.
Computer: ${JSON.stringify(a.computer)}. Finish this slice with a plain account of progress, what you learned, and the next useful step.
Recent journal (data): ${JSON.stringify(recent.map((x) => x.text))}\nMessages from your person: ${JSON.stringify(messages.map((x) => ({ text: x.text, attachments: x.attachments })))}`;
        const out = await createTask({ s, config, engine: { submit() {} }, principal: { requester: a.owner, via: 'actor-day', kind: 'user' },
            body: { task: prompt.slice(0, 16000), mode: 'balanced', budget: { per_task_usd: chosen.usd, per_day_usd: config.allowance.perDayUsd } }, assignmentOrigin: 'routine',
            beforeInsert: async () => {
                const locked = await s.db.maybe('SELECT * FROM actors WHERE id=$1 FOR UPDATE', [a.id]);
                const fresh = locked.enabled && !locked.active_task ? await pick(locked) : null;
                if (!fresh || fresh.goal.id !== g.id || fresh.usd < chosen.usd || fresh.ms < chosen.ms) return { status: 409, detail: 'The goal or its limits changed.' };
                // A message removed from the queue after it was read above must not reach the run: lock what is still
                // unread, and start again on the next tick when any is gone.
                const still = messages.length ? await s.db.many('SELECT id FROM actor_day_messages WHERE id=ANY($1) AND task_id IS NULL AND read_at IS NULL FOR UPDATE', [messages.map((m) => m.id)]) : [];
                if (still.length !== messages.length) return { status: 409, detail: 'The messages changed.' };
            }, afterInsert: async (task) => {
                await s.db.query('UPDATE tasks SET timeout_ms=$2 WHERE id=$1', [task.id, chosen.ms]);
                // The run keeps the lane and goal text it worked on: a later edit of the goal does not rewrite the day's review.
                await s.db.query(`INSERT INTO actor_day_runs (task_id,actor_id,goal_id,owner,day,reserved_usd,reserved_ms,created_at,lane,goal_text)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [task.id, a.id, g.id, a.owner, dayOf(s.now()), chosen.usd, chosen.ms, s.iso(), g.lane, g.text]);
                await addUsage({ actor_id: a.id, goal_id: g.id, owner: a.owner }, dayOf(s.now()), 0, 0, { runs: 1 });
                await s.db.query("UPDATE actors SET active_task=$2,status='working',updated_at=$3 WHERE id=$1", [a.id, task.id, s.iso()]);
                await s.db.query('UPDATE actor_day_goals SET next_due_at=$2,do_now=false WHERE id=$1', [g.id, date(s.now() + g.every_minutes * 60000)]);
                if (messages.length) await s.db.query('UPDATE actor_day_messages SET task_id=$2,in_prompt=true,read_at=$3 WHERE id=ANY($1) AND task_id IS NULL', [messages.map((m) => m.id), task.id, s.iso()]);
            } });
        // Inside a raise's transaction (answerLimit) the engine starts the task only once both have committed.
        if (out.status === 201) { const go = () => engine.submit(out.task.id); if (s.db.inTransaction && s.db.inTransaction()) s.db.afterCommit(go); else go(); return out.task; }
        why.detail = out.detail || null;
        return null;
    }
    // "Do it now" for one person, without waiting for (or running) everyone's tick: first finish the bookkeeping of a
    // run that already ended, then start this Actor's next goal. Says { task }, { busy } or why nothing started.
    // The goal the Actor's unfinished run works on, or null (none, or its task has ended and awaits its bookkeeping).
    async function workingOn(a) {
        const task = a && a.active_task ? await tasks.getTask(s, a.active_task) : null;
        if (!task || ['succeeded', 'failed', 'cancelled'].includes(task.state)) return null;
        const r = await run(task.id);
        return r ? r.goal_id : null;
    }
    // "Do it now" queues a goal under the Actor's lock, the one a run takes as it starts (startOne), so a run of this
    // very goal that started after the press's checks never leaves it queued again behind itself. False: the Actor is
    // on this goal now, and nothing is queued.
    function markDoNow(actorId, goalId, at) {
        return s.tx(async () => {
            const locked = await s.db.maybe('SELECT * FROM actors WHERE id=$1 FOR UPDATE', [actorId]);
            if (await workingOn(locked) === goalId) return false;
            await s.db.query('UPDATE actor_day_goals SET next_due_at=$2,do_now=true WHERE id=$1', [goalId, at]);
            return true;
        });
    }
    async function startNow(owner) {
        if (config.drill || !checkpoints || !checkpoints.enabled) return { detail: 'Your Actor cannot save its place yet. Ask the site owner to enable saved runs.' };
        let a = await get(owner);
        const held = a.active_task ? await tasks.getTask(s, a.active_task) : null;
        if (held && ['succeeded', 'failed', 'cancelled'].includes(held.state)) { await taskState(held); a = await get(owner); }
        if (!a.enabled) return { detail: 'Resume your Actor first.' };
        if (a.active_task) return { busy: a.active_task };
        const why = {};
        const task = await startOne(a, why);
        return task ? { task } : { detail: why.detail || null };
    }
    async function taskState(task) {
        const r = await run(task.id);
        if (!r) return;
        const ended = ['succeeded', 'failed', 'cancelled'].includes(task.state);
        if (task.state === 'running' && !r.segment_at) {
            await s.db.query('UPDATE actor_day_runs SET segment_at=$2 WHERE task_id=$1 AND segment_at IS NULL', [task.id, s.iso()]);
            await s.db.query("UPDATE actors SET status='working' WHERE id=$1 AND enabled", [r.actor_id]);
        }
        if (!ended) return;
        // Only a screen Run says was opened for this task is ended with it (AW-02): the model names an Ask's screen, so it
        // could be another task's. One Run cannot confirm is left to its own idle limit rather than ended unchecked.
        const held = await s.db.many('SELECT DISTINCT session_id FROM actor_day_asks WHERE task_id=$1 AND session_id IS NOT NULL', [task.id]);
        for (const h of held) {
            const seen = await ctx.computers.sessionOf(r.owner.slice(5), h.session_id).catch((err) => { ctx.log.warn('[Actor] day screen check:', err.message); return null; });
            if (seen && seen.task_id === task.id && seen.state !== 'ended') await ctx.computers.endSession(r.owner.slice(5), 'run:' + h.session_id).catch(() => {});
        }
        await segmentEnd(task.id);
        await s.db.query('UPDATE actor_day_runs SET finished_at=$2 WHERE task_id=$1 AND finished_at IS NULL', [task.id, s.iso()]);
        await s.db.query(`UPDATE actors SET active_task=NULL,status=CASE WHEN enabled THEN 'resting' ELSE 'paused' END,next_due_at=$2 WHERE id=$1 AND active_task=$3`, [r.actor_id, date(s.now() + 60000), task.id]);
        // Through the waits module, so a wait openvibe-sdk holds (plan 377) is stopped there too.
        if (waits && waits.closeForTask) await waits.closeForTask(task.id);
        else await s.db.query("UPDATE actor_waits SET status='cancelled',finished_at=$2 WHERE task_id=$1 AND status='waiting'", [task.id, s.iso()]);
        await journal(r, task.state === 'succeeded' ? plain(task.result && (task.result.answer || task.result.text)) || 'Finished this part of the goal.'
            : task.state === 'cancelled' ? 'Stopped when you paused this work.' : 'This part could not finish. I will try again when the goal is due.', { cost_usd: Number(task.cost_usd || 0) });
    }
    async function segmentEnd(taskId) {
        await s.tx(async () => {
            const r = await s.db.maybe('SELECT * FROM actor_day_runs WHERE task_id=$1 FOR UPDATE', [taskId]);
            if (!r || !r.segment_at) return;
            const begin = Date.parse(r.segment_at);
            const elapsed = Math.max(0, Math.min(s.now() - begin, Number(r.reserved_ms) - Number(r.active_ms)));
            // Split at UTC midnight: waiting time is absent because parking clears segment_at.
            let at = begin;
            while (at < begin + elapsed) {
                const end = Math.min(begin + elapsed, Date.parse(dayOf(at)) + 86400000);
                await addUsage(r, dayOf(at), 0, end - at);
                at = end;
            }
            await s.db.query('UPDATE actor_day_runs SET active_ms=active_ms+$2,segment_at=NULL WHERE task_id=$1', [taskId, elapsed]);
            await s.db.query("UPDATE actors SET status=CASE WHEN enabled THEN 'resting' ELSE 'paused' END WHERE active_task=$1", [taskId]);
        });
    }
    async function event(taskId, e) {
        if (e.kind !== 'output' || !['text', 'tool_result', 'tool_call'].includes(e.step)) return;
        const r = await run(taskId);
        if (!r) return;
        // Tool payloads may include secrets or raw HTML. Only the model's progress line and image reference belong here.
        if (e.step === 'text' && plain(e.text)) await journal(r, clean(e.text));
        // The screen tool journals directly, with its picture kept in this owner-only row (never on the result). Other looks use
        // the result only, never its raw input. An error can record generic progress, but names nothing.
        if (e.step === 'tool_result' && e.tool !== 'computer_screen' && LOOKING_TEXT[e.tool]) {
            const named = e.is_error ? '' : namedLooking(e);
            await journal(r, LOOKING_TEXT[e.tool], { looking_at: named || null });
        }
    }
    async function screen(taskId, { label, capture, saveThumbnail }) {
        try {
            const r = await run(taskId);
            if (r) return await journal(r, LOOKING_TEXT.computer_screen, { looking_at: plain(label, 300), capture, saveThumbnail });
        } catch {
            ctx.log.warn('[Actor] could not journal a screen look');
        }
        return null;
    }
    // Pending: unanswered, armed, its run still open and its wait still answerable (answer() refuses the rest).
    const asks = async (owner, all = false) => (await s.db.many(`SELECT q.* FROM actor_day_asks q
        JOIN tasks t ON t.id=q.task_id JOIN actor_waits w ON w.id=q.wait_id JOIN actors a ON a.id=q.actor_id
        WHERE q.owner=$1 AND w.remaining_ms IS NOT NULL
          AND ($2 OR (q.answered IS NULL AND a.enabled AND a.active_task=q.task_id
             AND w.status='waiting' AND w.deadline_at > $3 AND t.state IN ('running','needs_you')))
        ORDER BY q.created_at DESC LIMIT 100`, [owner, all, s.iso()])).map(askView);

    async function ask(taskId, input, actionHash = null, boundSession = null) {
        const r = await run(taskId);
        if (!r || !r.enabled || r.finished_at || !checkpoints || !checkpoints.enabled) fail('This Actor is paused.', 409);
        const kind = input.kind || 'answer_question';
        if ((kind === 'sign_in' && !boundSession) || !['approve_action', 'answer_question', 'do_yourself', 'sign_in'].includes(kind)) fail('Say what you need your person to do.');
        const evidence = kind === 'approve_action' ? actions.dayEvidence(input.evidence) : null;
        const text = kind === 'sign_in' ? SCREEN_ASK : kind === 'approve_action' ? evidence?.label || APPROVAL_ASK : plain(clean(input.text));
        if (!text) fail('Say what you need your person to do.');
        const options = kind === 'sign_in' ? ['Done'] : kind === 'approve_action' ? ['Approve', 'Decline']
            : Array.isArray(input.options) ? [...new Set(input.options.map((x) => plain(clean(x), 200)).filter(Boolean))].slice(0, 12) : [];
        const q = await s.tx(async () => {
            const a = await s.db.maybe('SELECT enabled,active_task FROM actors WHERE id=$1 FOR UPDATE', [r.actor_id]);
            if (!a?.enabled || a.active_task !== taskId) fail('This Actor is paused.', 409);
            const existing = await s.db.maybe('SELECT * FROM actor_day_asks WHERE task_id=$1 AND answered IS NULL ORDER BY created_at LIMIT 1', [taskId]);
            if (existing) return existing;
            const w = await waits.create({ taskId, requester: r.owner, source: 'time', seconds: 6 * 3600, onTimeout: 'fail',
                line: kind === 'approve_action' ? 'your approval to act' : kind === 'sign_in' ? 'you to finish a step on the Actor’s screen' : plain(text, 200) });
            return s.db.maybe(`INSERT INTO actor_day_asks (id,actor_id,goal_id,owner,task_id,wait_id,kind,text,options,action_hash,created_at,session_id,evidence)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13::jsonb) RETURNING *`,
            [s.newId('ask'), r.actor_id, r.goal_id, r.owner, taskId, w.id, kind === 'sign_in' ? 'do_yourself' : kind,
                text, JSON.stringify(options), actionHash, s.iso(), boundSession, JSON.stringify(evidence)]);
        });
        // The engine arms the durable wait after recording its checkpoint; until then this Ask is private.
        const view = askView(q);
        return { text: JSON.stringify({ waiting: true, ask: view }), data: view, park: { wait_id: q.wait_id } };
    }

    async function handoff(taskId, machine, desks, signal) {
        const r = await run(taskId);
        const session = OPEN_VIBE_SESSION.test(machine || '') ? machine.slice(4) : null;
        if (!r?.enabled || r.finished_at || r.computer.kind !== 'openvibe' || !session
            || desks?.taskId !== taskId || desks.placed !== machine
            || !await ctx.computers.attachedSession(r.owner.slice(5), session, taskId, { signal })) {
            return { text: 'Open this task’s attached Actor screen first.', isError: true };
        }
        return ask(taskId, { kind: 'sign_in' }, null, session);
    }

    async function resumedDesk(taskId, signal) {
        const r = await run(taskId);
        if (!r?.enabled || r.finished_at || r.computer.kind !== 'openvibe') return null;
        const handoff = await s.db.maybe(`SELECT q.session_id FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id
            WHERE q.task_id=$1 AND q.session_id IS NOT NULL AND q.answered->>'decision'='answer' AND w.status='woken'
            ORDER BY q.created_at DESC LIMIT 1`, [taskId]);
        return handoff && await ctx.computers.attachedSession(r.owner.slice(5), handoff.session_id, taskId, { signal })
            ? 'run:' + handoff.session_id : null;
    }

    async function waitReady(taskId, waitId) {
        const q = await s.db.maybe(`UPDATE actor_day_asks q SET notified_at=$3 FROM actor_waits w, actors a
            WHERE q.task_id=$1 AND q.wait_id=$2 AND q.answered IS NULL AND q.notified_at IS NULL
              AND w.id=q.wait_id AND w.status='waiting' AND w.remaining_ms IS NOT NULL AND w.deadline_at>$3
              AND a.id=q.actor_id AND a.enabled AND a.active_task=q.task_id RETURNING q.*`, [taskId, waitId, s.iso()]);
        if (!q) return;
        const view = askView(q);
        const safe = q.kind === 'approve_action' ? APPROVAL_ASK : view.text;
        await journal(await run(q.task_id), safe);
        if (notifier) await notifier.needsYou({ subject: q.owner.slice(5), what: safe, title: 'Your Actor needs you', url: `${config.baseUrl}/you?ask=${q.id}`, agent: await agentCard.cardForTaskId(s, q.task_id) });
    }

    // A refusal word sent to /answer (a page from before the Decline control went to /decline) never approves.
    const REFUSAL = /^(?:decline|not now|no)$/i;
    // Why an Ask can no longer take an answer, in the person's words, or null while it still can: the Actor is on, this
    // is still its current task, and the Ask's wait is open and in time. Checked when an answer starts, before each step
    // on the screen and when it is kept, so a Pause or the end of the wait in between stops it (AW-02).
    function ended(a, q) {
        if (!a || !a.enabled) return 'Your Actor is paused, so this Ask ended and your answer was not sent. Resume your Actor to carry on.';
        if (q.wait_status === 'timed_out' || q.deadline_at <= s.iso()) return 'This Ask ran out of time, so your answer was not sent.';
        if (a.active_task !== q.task_id || q.wait_status !== 'waiting' || !['running', 'needs_you'].includes(q.task_state)) return 'Your Actor has finished that task, so this Ask ended and your answer was not sent.';
        return null;
    }
    const locked = (id) => s.db.maybe(`SELECT q.*,w.status AS wait_status,w.deadline_at,w.remaining_ms,t.state AS task_state FROM actor_day_asks q
        JOIN actor_waits w ON w.id=q.wait_id JOIN tasks t ON t.id=q.task_id WHERE q.id=$1 FOR UPDATE OF q,w`, [id]);
    const CLAIM_MS = 120000;
    const held = (q, token) => q.answering && q.answering.token === token;
    // signIn is the person's own Network sign-in (routes: ownNetworkToken). Handing a screen back is their own act at Run
    // (DESK-01), so an answer that would hand one back is refused without it, before the Ask is taken or anything saved.
    async function answer(owner, id, body, decline = false, { signIn = null } = {}) {
        const first = await s.db.maybe('SELECT q.*,w.status AS wait_status,w.deadline_at FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id WHERE q.id=$1 AND q.owner=$2', [id, owner]);
        if (!first) fail('Ask not found.', 404);
        if (first.answered) return askView(first);
        if (first.kind === 'approve_action' && REFUSAL.test(plain(body && body.text, 40))) decline = true;
        // A sign-in or an approval keeps no words (a credential typed there is never stored), nor does a decline.
        const text = !first.session_id && first.kind !== 'approve_action' && !decline ? plain(clean(body && body.text), 4000) : '';
        if (!decline && first.kind === 'answer_question' && !text) fail('Write your answer.');
        if (first.session_id && !decline && !signIn) fail('Sign in again: your own sign-in is needed to give the screen back.', 401);
        // One answer at a time: the first takes the Ask (a token, kept a short while so a crash cannot hold it for good); a
        // second answer or a decline meanwhile is refused instead of saving or handing back the screen again.
        const token = crypto.randomUUID();
        const q = await s.tx(async () => {
            const a = await s.db.maybe('SELECT enabled,active_task FROM actors WHERE id=$1 FOR UPDATE', [first.actor_id]);
            const row = await locked(id);
            if (row.answered) return row;
            const why = ended(a, row);
            if (why) fail(why, 409);
            // The engine arms the wait after saving its checkpoint; until then the Ask is private and takes no answer.
            if (row.remaining_ms == null) fail('The Actor is saving its place. Please try again.', 409);
            if (row.answering && row.answering.token && Date.parse(row.answering.at) > s.now() - CLAIM_MS) fail('This Ask is being answered already. Look again in a moment.', 409);
            return s.db.maybe(`UPDATE actor_day_asks SET answering=COALESCE(answering,'{}'::jsonb) || $2::jsonb WHERE id=$1 RETURNING *`, [id, JSON.stringify({ token, at: s.iso() })]);
        });
        if (q.answered) return askView(q);
        let row;
        try {
            const screen = q.session_id && !decline ? await handBack(owner, q, token, signIn) : null;
            const answered = { at: s.iso(), decision: decline ? 'decline' : 'answer', ...(text ? { text } : {}), ...(screen ? { screen } : {}) };
            // What the person is told besides: what became of the screen, and when their answer is longer than the woken
            // task can be given whole, how much of it it reads (it is told the rest was cut, and nothing is cut silently).
            // The note is part of what the task reads, so how much of the text fits is worked out with the note in place.
            const noteFor = (cut) => [SCREEN_NOTES[screen], cut ? `Your Actor reads the first ${cut.shown} characters of your answer; it is told the rest was cut.` : null].filter(Boolean).join(' ');
            let cut = null;
            for (let i = 0; i < 4; i += 1) {
                const note = noteFor(cut);
                const next = latestView({ ...q, answered: { ...answered, ...(note ? { note } : {}) } }).cut;
                if (JSON.stringify(next) === JSON.stringify(cut)) break;
                cut = next;
            }
            if (noteFor(cut)) answered.note = noteFor(cut);
            // Kept once, and only while the Ask still holds: the Actor on, the same task, the wait open, this answer's token.
            row = await s.tx(async () => {
                const a = await s.db.maybe('SELECT enabled,active_task FROM actors WHERE id=$1 FOR UPDATE', [q.actor_id]);
                const cur = await locked(id);
                if (cur.answered) return cur;
                if (!held(cur, token)) fail('This Ask is being answered already. Look again in a moment.', 409);
                const why = ended(a, cur);
                if (why) fail(why, 409);
                return s.db.maybe(`UPDATE actor_day_asks SET answered=$2::jsonb,answering=answering - 'token' - 'at' WHERE id=$1 AND answered IS NULL RETURNING *`, [id, JSON.stringify(answered)]);
            });
        } catch (err) {
            // What already happened on the screen stays recorded; only the hold is let go, so the person can try again.
            await s.db.query(`UPDATE actor_day_asks SET answering=answering - 'token' - 'at' WHERE id=$1 AND answering->>'token'=$2`, [id, token]);
            throw err;
        }
        await resumeAnswers();
        return askView(row);
    }
    // The screen an Ask named is the Actor's to use only while Run says it is running and was opened for this task, and
    // that task is still the Actor's current one with the Actor on (AW-02). The answer, the screen controls and their
    // picture use this one check. Run that cannot be reached throws (502), so the caller can say it may be retried.
    async function liveScreen(owner, sessionId, taskId) {
        if (!await screenRuns(owner, sessionId, taskId)) return false;
        const a = await s.db.maybe('SELECT enabled,active_task FROM actors WHERE owner=$1', [owner]);
        return !!(a && a.enabled && a.active_task === taskId);
    }
    // Run's part of that check alone: the session is running and was opened for this task.
    async function screenRuns(owner, sessionId, taskId) {
        const seen = await ctx.computers.sessionOf(owner.slice(5), sessionId)
            .catch(() => fail('Your Actor’s screen could not be reached. Try again.', 502));
        return !!(seen && seen.state === 'running' && seen.task_id === taskId);
    }
    // A sign-in Ask gives its screen back to the Actor only through liveScreen. Save, then hand back, each at most once:
    // a step is recorded on the Ask only once Run confirmed it (CONFIRMED) and Run still had the screen running for this
    // task after it, so trying again after a failure does only what is left. A sign-in saved before the screen closed
    // is kept and said ('saved'); a closed, missing or other screen is neither saved to the Actor's sign-ins nor taken
    // back ('closed'); a screen that closed while a save was being tried may or may not have kept it ('unsure'). Before
    // each step the Ask is checked again, so a Pause or the end of the wait meanwhile stops it there.
    async function handBack(owner, q, token, signIn) {
        const subject = owner.slice(5);
        const done = { ...(q.answering || {}) };
        const record = async (field) => {
            done[field] = s.iso();
            await s.db.query(`UPDATE actor_day_asks SET answering=answering || $2::jsonb WHERE id=$1 AND answering->>'token'=$3`, [q.id, JSON.stringify({ [field]: done[field] }), token]);
        };
        const reached = (look) => look(owner, q.session_id, q.task_id).catch((err) => {
            if (err.status === 502) fail(done.saved_at ? 'Your sign-in was saved, but your Actor’s screen could not be reached, so your answer was not sent yet. Try again.'
                : 'Your Actor’s screen could not be reached, so your answer was not saved. Try again.', 502);
            throw err;
        });
        const gone = async () => { await fence(q, token); return done.saved_at ? 'saved' : done.save_tried_at ? 'unsure' : 'closed'; };
        if (!await reached(liveScreen)) return gone();
        for (const [action, key] of [['save', 'saved_at'], ['back', 'returned_at']]) {
            if (done[key]) continue;
            await fence(q, token);
            // A save once tried may have happened even when Run's reply is lost, so a screen that closes after this is
            // never said to have saved nothing.
            if (action === 'save' && !done.save_tried_at) await record('save_tried_at');
            // The give back goes to Run with the person's own sign-in, never Actor's service token (DESK-01); Run refusing
            // that sign-in (expired) is said as such, so the person signs in again rather than retrying in vain.
            const out = await ctx.computers.personSession(subject, q.session_id, action, {}, action === 'back' ? { token: signIn } : {}).catch((err) => {
                if (action === 'back' && err && err.status === 401) fail('Your sign-in was saved, but your own sign-in is needed to give the screen back. Sign in again.', 401);
                return null;
            });
            // Run answers a save on a screen that has just ended as if it worked, so Run is asked again after. What Run
            // confirmed is recorded even if the Actor was paused or the wait ended meanwhile; the next fence or the
            // keeping of the answer stops there.
            const live = await reached(screenRuns);
            if (live && CONFIRMED[action](out)) { await record(key); continue; }
            if (!live) return gone();
            fail(action === 'back' ? 'Your sign-in was saved, but your Actor could not take its screen back, so your answer was not sent yet. Try again.'
                : 'Your Actor’s screen did not confirm that your sign-in was saved, so your answer was not sent yet. Try again.', 502);
        }
        return 'returned';
    }
    async function fence(q, token) {
        const a = await s.db.maybe('SELECT enabled,active_task FROM actors WHERE id=$1', [q.actor_id]);
        const cur = await s.db.maybe(`SELECT q.*,w.status AS wait_status,w.deadline_at,t.state AS task_state FROM actor_day_asks q
            JOIN actor_waits w ON w.id=q.wait_id JOIN tasks t ON t.id=q.task_id WHERE q.id=$1`, [q.id]);
        if (!cur || cur.answered || !held(cur, token)) fail('This Ask is being answered already. Look again in a moment.', 409);
        const why = ended(a, cur);
        if (why) fail(why, 409);
    }
    // Wakes every parked run whose ask was answered, or only `taskId`'s (the engine, right after that run parked).
    async function resumeAnswers(taskId = null) {
        const pending = await s.db.many(`SELECT q.*,w.remaining_ms FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id JOIN actors a ON a.id=q.actor_id
            WHERE q.answered IS NOT NULL AND w.status='waiting' AND w.remaining_ms IS NOT NULL AND a.enabled AND w.deadline_at > $1
            AND ($2::text IS NULL OR q.task_id=$2) LIMIT 50`, [s.iso(), taskId]);
        for (const q of pending) {
            const queued = await s.tx(async () => {
                const a = await s.db.maybe('SELECT * FROM actors WHERE id=$1 FOR UPDATE', [q.actor_id]);
                if (!a.enabled || a.active_task !== q.task_id) return false;
                const t = await s.db.maybe('SELECT state FROM tasks WHERE id=$1 FOR UPDATE', [q.task_id]);
                if (!t || !['running','needs_you'].includes(t.state)) return false;
                const w = waits && waits.wakeForAnswer ? await waits.wakeForAnswer(q.wait_id) : await waitStore.markWoken(s, q.wait_id, { by: 'person', at: s.iso() });
                if (!w) return false;
                // resumes starts NULL: NULL+1 stayed NULL, so the engine saw no resume and ran the task again from its
                // beginning, where the answer never reached it (AW-02). Counted as the engine's own wake does.
                return s.db.maybe("UPDATE tasks SET state='queued',resumes=COALESCE(resumes,0)+1,finished_at=NULL,timeout_ms=LEAST(timeout_ms,$2) WHERE id=$1 AND state IN ('running','needs_you') RETURNING id", [q.task_id, Math.max(1, Number(w.remaining_ms))]);
            });
            if (queued) engine.submit(q.task_id);
        }
    }
    // What the person answered, for the woken run (AW-02). The latest answer comes first and gets all the room the run
    // gives the event's data (WAKE_ROOM); earlier ones follow only while they fit. Whatever has to be cut says so
    // (text_cut: how much of how much is shown), and the notice says it too, so nothing the person wrote is cut silently.
    async function wakePayload(taskId) {
        const rows = await s.db.many('SELECT id,kind,text,session_id,answered FROM actor_day_asks WHERE task_id=$1 AND answered IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 4', [taskId]);
        if (!rows.length) return null;
        const { view: latest, cut } = latestView(rows[0]);
        const payload = { latest, earlier: [] };
        for (const r of rows.slice(1)) {
            const next = { ...payload, earlier: [...payload.earlier, askEntry(r, EARLIER_CHARS)] };
            if (JSON.stringify(next).length > WAKE_ROOM) break;
            payload.earlier = next.earlier;
        }
        const told = { closed: ' The screen you handed over had already closed when they answered: nothing on it was saved and you do not have it back. Open a new one if you still need it.',
            saved: ' Their sign-in on the screen you handed over was saved, but that screen closed before you could take it back. Open a new one; the sign-in is kept.',
            unsure: ' The screen you handed over closed while their sign-in was being saved, so it may not have been kept, and you do not have that screen back. Open a new one and check whether you are signed in.',
            returned: ' They gave the screen back to you: look at it again before you go on.' }[rows[0].answered.screen] || '';
        const long = cut ? ` Their answer was too long to give you whole: you have its first ${cut.shown} of ${cut.of} characters. Ask them for the rest if you need it.` : '';
        return { notice: 'Your person answered. Continue this goal within its limits. An approved action runs once, in its own place, and its result is there: do not repeat it. A decline is final.' + told + long,
            event: { event_type: 'actor.ask.answered', at: rows[0].answered.at, payload } };
    }
    async function guardTool(taskId, name, input, tool) {
        const r = await run(taskId);
        if (!r) return null;
        if (!r.enabled || r.finished_at) return { text: 'Your Actor is paused.', isError: true };
        if (!LANES[r.lane].tools.includes(name)) return { text: 'This tool is outside this goal’s lane.', isError: true };
        if (DESK.includes(name)) {
            if (r.computer.kind === 'none') return { text: 'No computer is selected for this Actor.', isError: true };
            if (r.computer.kind === 'link' && input.machine !== r.computer.machine_id) return { text: 'Use only the Link computer your person selected.', isError: true };
            if (r.computer.kind === 'openvibe' && input.machine && input.machine !== 'any' && !OPEN_VIBE_SESSION.test(String(input.machine))) return { text: 'Use the OpenVibe computer selected for this Actor.', isError: true };
        }
        if (name === 'hand_to_person') return { approved: true };
        if (tool.acts !== true || LOCAL.has(name)) return null;
        const hash = fingerprint(name, input);
        const prior = await s.db.maybe('SELECT * FROM actor_day_asks WHERE task_id=$1 AND action_hash=$2 ORDER BY created_at DESC LIMIT 1', [taskId, hash]);
        if (prior && prior.answered) {
            // Only an explicit approval runs; any other recorded decision refuses.
            if (prior.answered.decision !== 'answer') return { text: 'Your person declined this action. Continue without it.', isError: true };
            const won = await s.db.maybe('UPDATE actor_day_asks SET used_at=$2 WHERE id=$1 AND used_at IS NULL RETURNING id', [prior.id, s.iso()]);
            return won ? { approved: true } : { text: 'This approval has already been used. Check the result; do not repeat the action.', isError: true };
        }
        return ask(taskId, { kind: 'approve_action', evidence: actions.dayAction(name, input) }, hash);
    }
    // The approval a parked call waited for, for the exact input it parked with (the resumed run executes it in place,
    // so the model never needs the protected arguments back). null: not an approval, or not answered yet.
    async function parkedDecision(taskId, waitId, name, input) {
        const q = await s.db.maybe('SELECT kind,action_hash,answered FROM actor_day_asks WHERE task_id=$1 AND wait_id=$2', [taskId, waitId]);
        if (!q || q.kind !== 'approve_action' || !q.answered) return null;
        if (q.answered.decision !== 'answer') return 'decline';
        return q.action_hash && q.action_hash === fingerprint(name, input) ? 'answer' : 'changed';
    }
    // A step the guard runs only after an atomic approval claim (used_at): after a stop it can go back through the
    // guard, which either asks again or refuses a used approval, so it never runs twice.
    const guarded = (name, tool) => Boolean(tool && tool.acts === true && !LOCAL.has(name) && name !== 'hand_to_person');
    // An Ask whose wait was written but never armed (the process stopped before the engine saved remaining_ms).
    const unarmedAsk = (taskId) => s.db.maybe(`SELECT q.id,q.wait_id FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id
        WHERE q.task_id=$1 AND q.answered IS NULL AND w.status='waiting' AND w.remaining_ms IS NULL ORDER BY q.created_at DESC LIMIT 1`, [taskId]);
    async function tick() {
        if (config.drill || !checkpoints || !checkpoints.enabled) return [];
        await resumeAnswers();
        const ready = await s.db.many(`SELECT q.task_id,q.wait_id FROM actor_day_asks q JOIN actor_waits w ON w.id=q.wait_id
            WHERE q.notified_at IS NULL AND q.answered IS NULL AND w.status='waiting' AND w.remaining_ms IS NOT NULL
              AND w.deadline_at>$1 ORDER BY q.created_at LIMIT 50`, [s.iso()]);
        for (const q of ready) await waitReady(q.task_id, q.wait_id).catch(() => {});
        // Repair a crash after task completion but before its day card was updated.
        const ended = await s.db.many(`SELECT t.* FROM actors a JOIN tasks t ON t.id=a.active_task WHERE t.state IN ('succeeded','failed','cancelled')`);
        for (const t of ended) await taskState(t);
        const due = await s.db.many('SELECT * FROM actors WHERE enabled AND active_task IS NULL AND next_due_at <= $1 ORDER BY next_due_at LIMIT 50', [s.iso()]);
        const started = [];
        for (const a of due) {
            const task = await startOne(a);
            if (task) started.push(task.id);
            else await s.db.query('UPDATE actors SET next_due_at=$2 WHERE id=$1 AND active_task IS NULL', [a.id, date(s.now() + 60000)]);
        }
        return started;
    }
    function startJobs() {
        if (config.drill || config.nodeEnv === 'test') return [];
        return [require('../utils/jobs').every('actor-day', 15000, tick, { initialDelayMs: 1000, log: ctx.log })];
    }
    const review = require('./review').createReview(ctx, { signedIn, get, askView });
    const page = require('./page-data').createPageData(ctx, { ensure, get, run, goals, queue, now, startNow, journalPage, room, usage, liveScreen, review, workingOn, markDoNow });
    const teams = createTeams({ s, ensure });
    return { ...page, review, ensure, teams, get, update, answerLimit, goals, saveGoal, removeGoal, usage, now, setEnabled, tell, unqueue, journalPage, receipts, scorecard, asks, ask, answer, switchRunModel,
        run, taskState, recordSpend, segmentEnd, event, screen, guardTool, guarded, parkedDecision, unarmedAsk, handoff, resumedDesk, waitReady, safeToolEvent: actions.dayToolEvent, safeToolInput: actions.dayToolInput, wakePayload, resumeAnswers, liveScreen, tick, startJobs, lanes: LANES };
}
module.exports = { createDay, askView, fingerprint, budget };
