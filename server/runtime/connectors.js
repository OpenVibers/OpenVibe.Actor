'use strict';

/**
 * The connectors (plan §Z.6): the groups of tools a person — and the owner — can switch off.
 *
 * A connector is one OpenVibe service a person can reach: OpenVibe.Tools, Link (their computers), Bot (their
 * robots), Codes (coding tasks), Space (their pages), Watch (their schedules), Tips (spending), Locker (their saved
 * logins), and — from the next job — Download (their files), Mail (their email) and Run (the shared nodes).
 *
 * The manifest below is the one list every surface reads: the registry (which tools a run may call), the person's
 * Settings page (a switch per connector), the owner's page (a switch and a daily cap per connector) and the API.
 *
 * Two switches are stored, both in Actor's own database:
 *   - the owner's (actor_connector_settings): per connector `enabled` (true unless the owner says otherwise) and
 *     `daily_cap` (null = no cap): how many calls one person may make to that connector in one UTC day;
 *   - the person's (actor_person_connector_settings): per connector `enabled`, null = the connector's default.
 *
 * The owner's switch wins: a connector the owner turned off is off for everyone, and the person's own row for it is
 * never read. A tool with no connector is a core tool — always on. A connector whose risk is `sends` or `spends`
 * is off until the person turns it on.
 *
 * The state is read per request (never cached in the process for a person's rows) and travels in the run's context,
 * so one person's change is seen by the next run of theirs and by nobody else's.
 */

// ── The manifest ───────────────────────────────────────────────────────────────────────────────────────────────────
// id: the stable name of the group · name: the plain words a person reads · service: the domain it reaches
// what: one sentence about it · risk: what it does (reads | writes | sends | spends) · default: on or off at first.
const CONNECTORS = [
    {
        id: 'openvibe',
        name: 'OpenVibe search',
        service: 'openvibe.network',
        what: 'Search OpenVibe and the web, read a page, and look up places, weather, sports and prices.',
        risk: 'reads',
        default: true,
    },
    {
        id: 'tools',
        name: 'OpenVibe.Tools',
        service: 'openvibe.tools',
        what: 'Run the small apps on OpenVibe.Tools, and make charts and files with them.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'computers',
        name: 'Your computers',
        service: 'openvibe.link',
        what: 'Use the computers and desks on your own Link machines: run programs, read the screen, click and type.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'robots',
        name: 'Your robots',
        service: 'openvibe.bot',
        what: 'Let the agent move your robots and see what they are doing.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'codes',
        name: 'Coding tasks',
        service: 'openvibe.codes',
        what: 'Run a coding task on your own machine with OpenVibe.Codes.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'git',
        name: 'Your code on OpenVibe.Git',
        service: 'openvibe.git',
        what: 'Make repositories on git.openvibe.codes, commit files to them and open changes for you to merge.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'space',
        name: 'Your spaces',
        service: 'openvibe.space',
        what: 'Build pages and files in your OpenVibe spaces, and publish them.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'phone',
        name: 'Your phone',
        service: 'openvibe.link',
        what: 'Ask your phone for a photo or your location, and send yourself a message.',
        risk: 'reads',
        default: true,
    },
    {
        id: 'schedules',
        name: 'Your schedules',
        service: 'openvibe.watch',
        what: 'Run your agent on a schedule, and keep a routine going.',
        risk: 'writes',
        default: true,
    },
    {
        id: 'money',
        name: 'Spending',
        service: 'openvibe.tips',
        // 12-11, the owner: "It should be capable of spending, but just that part, like, is weird with the tips": the
        // switch is about spending your Vibes, each payment approved by you; tipping is one way it may pay.
        what: 'Let the agent spend your Vibes on OpenVibe, once you approve each payment.',
        risk: 'spends',
        default: false,
    },
    {
        id: 'logins',
        name: 'Your saved logins',
        service: 'openvibe.locker',
        what: 'Fill in a login for a site with the credentials you saved in Locker.',
        // It uses the person's own passwords: off until they turn it on, like spending (11-13, main review).
        risk: 'secrets',
        default: false,
    },
    {
        id: 'files',
        name: 'Files',
        service: 'openvibe.download',
        what: 'Read and write the files in your OpenVibe.Download space.',
        risk: 'reads',
        default: true,
    },
    {
        id: 'email',
        name: 'Email',
        service: 'openvibe.mail',
        what: 'Read the mail at your OpenVibe.Email address and answer it.',
        risk: 'sends',
        default: false,
    },
    {
        id: 'shared_nodes',
        name: 'Shared nodes',
        service: 'openvibe.run',
        what: 'Run steps on the shared nodes you can reach.',
        risk: 'writes',
        default: true,
    },
];

const BY_ID = new Map(CONNECTORS.map((c) => [c.id, c]));
const CONNECTOR_IDS = CONNECTORS.map((c) => c.id);

// The core tools: a tool with no connector. They are always on — they are the agent itself (thinking, time, memory,
// the people it talks to, the skills it loads and the list of tools it may use).
const CORE_TOOLS = [
    'calculate',
    'convert_time',
    'time_in',
    'wait_for',
    'recall',
    'remember',
    'ask_person',
    'hand_to_person',
    'learn_from_person',
    'learn_from_words',
    'load_skill',
    'find_tools',
];

// What a risk means in words a person reads.
const RISK_WORDS = {
    reads: 'reads your things',
    writes: 'changes things',
    sends: 'sends things out',
    spends: 'spends your money',
    secrets: 'uses your saved passwords',
};

/** Is this one of the manifest's ids? */
function isConnectorId(id) {
    return typeof id === 'string' && BY_ID.has(id);
}

const isPaused = (c) => !!c && (typeof c.paused === 'function' ? c.paused() : !!c.paused);

/** The manifest, one plain copy per caller (nobody may change it in place); a paused connector is in no list. */
function manifest() {
    return CONNECTORS.filter((c) => !isPaused(c)).map(({ paused, ...c }) => ({ ...c }));
}

/** One connector of the manifest, or null. */
function get(id) {
    return BY_ID.get(id) || null;
}

/**
 * The line the loop shows when a tool's connector is off. `why` says whose switch it is: the person's own (the default),
 * `everyone` (the owner's switch, or a limit that cannot be counted), or `unknown` (the switches could not be read).
 */
function offMessage(id, why = null) {
    const c = BY_ID.get(id);
    const name = c ? c.name : 'That connector';
    if (why === 'unknown') return `${name} did not run: the connector switches could not be read, so no connector runs in this task. Try again in a moment.`;
    if (why === 'everyone') return `${name} is off for everyone on this Actor: only its owner can turn it on`;
    return `${name} is off for your agent: turn it on in Settings → Connectors`;
}

/**
 * The line the loop shows when a person used up the day's calls of a connector. `left` is callsLeft() read just after
 * the refusal (plan 380), so the agent's reply can say how many calls the person has left today: null when the counts
 * could not be read (it says so, never "none left"), undefined for a caller that did not read them.
 */
function capMessage(id, cap, left) {
    const c = BY_ID.get(id);
    const name = c ? c.name : 'That connector';
    const head = `${name} has had all ${cap} calls of today. Ask the owner to raise the limit, or wait for tomorrow.`;
    if (left === undefined) return head;
    return `${head} ${leftLine(left)}`;
}

/** The calls left today in one line for the model: "Calls left today: Your robots none of 3; Files 2 of 5. …" */
function leftLine(left) {
    if (!Array.isArray(left)) return 'The calls left today could not be read just now.';
    if (!left.length) return 'None of your connectors has a daily limit now.';
    const each = left.map((c) => `${c.name} ${c.left === 0 ? 'none' : String(c.left)} of ${c.cap}`).join('; ');
    return `Calls left today: ${each}. Counts start again at midnight UTC.`;
}

/**
 * The connectors a run's events show Actor refused a call of, in order, each once. Only the registry's own refusal
 * counts: Actor marks the step with `refused_connector` (kept beside the event, off the wire): a tool_result the
 * registry refused, or a sub-agent's `delegate` step (a list: the child's own steps are not stored). The words alone
 * are never read, so a tool or a connected server that answers an error in the same words is not taken for a refusal.
 */
function refusedIn(events) {
    const out = [];
    for (const e of events || []) {
        if (!e || e.refused_connector == null) continue;
        const ids = Array.isArray(e.refused_connector) ? e.refused_connector : [e.refused_connector];
        for (const id of ids) if (isConnectorId(id) && !out.includes(id)) out.push(id);
    }
    return out;
}

/**
 * The calls one person has left today of every connector with a daily limit, from load()'s state: the connectors the
 * owner left on and capped, in the manifest's order. → [{ id, name, cap, calls, left }]
 */
function callsLeft(state) {
    const out = [];
    for (const c of manifest()) {
        const row = state && state.connectors ? state.connectors[c.id] : null;
        if (!row || row.offForEveryone || row.cap == null || row.cap < 1) continue;
        const calls = Math.max(0, Number(row.calls) || 0);
        out.push({ id: c.id, name: c.name, cap: row.cap, calls, left: Math.max(0, row.cap - calls) });
    }
    return out;
}

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

/**
 * The switches as they are for one requester right now.
 *
 * The owner's rows are read once for the site; the person's rows are read for that person only. A connector the
 * owner turned off is off for everyone and the person's own row for it is left alone.
 *
 * Returns { requester, connectors, off, take }:
 *   connectors[id] = { id, name, service, what, risk, default, ownerEnabled, personEnabled, enabled, cap, calls }
 *   off            = the ids that are off for this requester (the registry leaves their tools out)
 *   take(id)       = count one call that is about to run and say whether it may (the owner's switch and daily cap as
 *                    they are now, on the UTC day it runs)
 *
 * `enabled` is what dispatch does: a connector whose stored limit is not a positive number (the table refuses one,
 * so this is a safeguard) is off, never unlimited and never on-but-refused.
 */
async function load(s, { requester = null, now = null } = {}) {
    const clock = now != null ? now : (typeof s.now === 'function' ? s.now() : Date.now());
    const ownerRows = await s.db.many('SELECT connector_id, enabled, daily_cap FROM actor_connector_settings');
    const ownerById = new Map(ownerRows.map((r) => [r.connector_id, r]));
    const personRows = requester
        ? await s.db.many('SELECT connector_id, enabled FROM actor_person_connector_settings WHERE requester = $1', [requester])
        : [];
    const personById = new Map(personRows.map((r) => [r.connector_id, r]));
    const day = dayOf(clock);
    const callRows = requester
        ? await s.db.many('SELECT connector_id, calls FROM actor_connector_calls WHERE requester = $1 AND day = $2', [requester, day])
        : [];
    const callsById = new Map(callRows.map((r) => [r.connector_id, Number(r.calls) || 0]));

    const connectors = {};
    const off = new Set();
    for (const c of CONNECTORS) {
        const own = ownerById.get(c.id) || null;
        const ownerEnabled = own ? own.enabled !== false : true;
        const own2 = personById.get(c.id) || null;
        const personEnabled = own2 && own2.enabled != null ? own2.enabled === true : null;
        const stored = own && own.daily_cap != null ? Number(own.daily_cap) : null;
        // A stored limit is always 1 or more (the table's check); anything else is no calls at all, never no limit.
        const cap = stored == null ? null : (Number.isInteger(stored) && stored > 0 ? stored : 0);
        // The owner's switch wins; the person's own switch is read only while the owner left the connector on.
        const enabled = !isPaused(c) && ownerEnabled && cap !== 0 && (personEnabled == null ? c.default : personEnabled);
        connectors[c.id] = {
            id: c.id,
            name: c.name,
            service: c.service,
            what: c.what,
            risk: c.risk,
            default: c.default,
            ownerEnabled,
            personEnabled,
            enabled,
            offForEveryone: !ownerEnabled || cap === 0,
            cap,
            calls: callsById.get(c.id) || 0,
            tools: [],
        };
        if (!enabled) off.add(c.id);
    }

    /**
     * Count one call of a connector for this person, just before it runs, and say whether it may run. The owner's switch
     * and limit are read as they are now (a change in the middle of a run counts at once), and the call is counted on
     * the UTC day it is made (a run that crosses midnight counts on the new day). One statement both checks the limit
     * and counts, so two calls at the same moment can never both take the last one. Every call is counted, with a
     * limit or not, so a limit set later in the day sees the calls already made.
     * Returns { ok, used, cap, off, left }: `off` when the owner turned it off (or its limit cannot be counted); `left`
     * only on a refusal for the limit (callsLeft(), or null when the counts could not be read).
     */
    async function take(id, { now: at = null } = {}) {
        const clockNow = at != null ? at : (typeof s.now === 'function' ? s.now() : Date.now());
        const today = dayOf(clockNow);
        const out = await s.tx(async () => {
            const own = await s.db.maybe('SELECT enabled, daily_cap FROM actor_connector_settings WHERE connector_id = $1', [id]);
            const stored = own && own.daily_cap != null ? Number(own.daily_cap) : null;
            const limit = stored == null ? null : (Number.isInteger(stored) && stored > 0 ? stored : 0);
            if (!isConnectorId(id) || isPaused(BY_ID.get(id)) || (own && own.enabled === false) || limit === 0) {
                return { ok: false, used: 0, cap: limit, off: true };
            }
            if (!requester) return { ok: true, used: 0, cap: limit };
            const row = await s.db.maybe(
                `INSERT INTO actor_connector_calls AS c (requester, connector_id, day, calls) VALUES ($1, $2, $3, 1)
                 ON CONFLICT (requester, connector_id, day) DO UPDATE SET calls = c.calls + 1
                 WHERE $4::integer IS NULL OR c.calls < $4::integer
                 RETURNING calls`,
                [requester, id, today, limit],
            );
            if (row) return { ok: true, used: Number(row.calls) || 0, cap: limit };
            const full = await s.db.maybe('SELECT calls FROM actor_connector_calls WHERE requester = $1 AND connector_id = $2 AND day = $3', [requester, id, today]);
            return { ok: false, used: full ? Number(full.calls) || 0 : 0, cap: limit };
        });
        // Refused for its limit (plan 380): the calls left today of every capped connector, read now, after the refusal
        // and on the same UTC day, so the agent can tell the person. A read that fails is null, never "none left".
        if (out && out.ok === false && !out.off) out.left = await leftToday(today).catch(() => null);
        return out;
    }

    /**
     * callsLeft() of this person on one UTC day, from the owner's switches and the counts as they are now. A connector
     * this run refuses before any count (`off`: the person's own switch, a connector off until they turn it on, or one
     * the owner had off when the run began) is left out: the agent can make none of its calls, so it is no call left.
     */
    async function leftToday(today) {
        const owners = await s.db.many('SELECT connector_id, enabled, daily_cap FROM actor_connector_settings');
        const calls = await s.db.many('SELECT connector_id, calls FROM actor_connector_calls WHERE requester = $1 AND day = $2', [requester, today]);
        const used = new Map(calls.map((r) => [r.connector_id, Number(r.calls) || 0]));
        const now = {};
        for (const r of owners) {
            if (off.has(r.connector_id)) continue;
            const stored = r.daily_cap != null ? Number(r.daily_cap) : null;
            const cap = stored == null ? null : (Number.isInteger(stored) && stored > 0 ? stored : 0);
            now[r.connector_id] = { cap, offForEveryone: r.enabled === false || cap === 0, calls: used.get(r.connector_id) || 0 };
        }
        return callsLeft({ connectors: now });
    }

    return { requester, connectors, off, take };
}

/**
 * The switches of a run whose switches could not be read: every connector is off for it (the owner may have turned one
 * off, and spending, saved logins and email wait for the person), so nothing runs on a guess. Core tools still run.
 */
function unknown({ requester = null } = {}) {
    const connectors = {};
    for (const c of CONNECTORS) {
        connectors[c.id] = {
            id: c.id, name: c.name, service: c.service, what: c.what, risk: c.risk, default: c.default,
            ownerEnabled: null, personEnabled: null, enabled: false, offForEveryone: false, cap: null, calls: 0, tools: [],
        };
    }
    return {
        requester,
        unknown: true,
        connectors,
        off: new Set(CONNECTOR_IDS),
        take: async () => ({ ok: false, used: 0, cap: null, off: true }),
    };
}

/** The owner's switch for one connector (its row, or the default). */
async function ownerSwitch(s, id, { now = Date.now() } = {}) {
    const row = await s.db.maybe('SELECT connector_id, enabled, daily_cap FROM actor_connector_settings WHERE connector_id = $1', [id]);
    const c = get(id);
    return {
        id,
        name: c ? c.name : id,
        service: c ? c.service : '',
        what: c ? c.what : '',
        risk: c ? c.risk : 'reads',
        default: c ? c.default : true,
        enabled: row ? row.enabled !== false : true,
        daily_cap: row && row.daily_cap != null ? Number(row.daily_cap) : null,
        updated_at: row ? row.updated_at || null : null,
    };
}

/** The owner's switch, saved. `dailyCap` null means no cap; otherwise 1 or more (0 is refused before it gets here). */
async function setOwnerSwitch(s, id, { enabled = null, dailyCap = undefined, who = null, now = Date.now() } = {}) {
    const at = new Date(now).toISOString();
    const row = await s.db.maybe('SELECT connector_id FROM actor_connector_settings WHERE connector_id = $1', [id]);
    if (!row) {
        await s.db.query(
            'INSERT INTO actor_connector_settings (connector_id, enabled, daily_cap, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)',
            [id, enabled === null ? true : enabled === true, dailyCap === undefined ? null : dailyCap, who, at],
        );
        return await ownerSwitch(s, id, { now });
    }
    const set = ['updated_at = $2', 'updated_by = $3'];
    const values = [id, at, who];
    if (enabled !== null && enabled !== undefined) { values.push(enabled === true); set.push(`enabled = $${values.length}`); }
    if (dailyCap !== undefined) { values.push(dailyCap == null ? null : Number(dailyCap)); set.push(`daily_cap = $${values.length}`); }
    await s.db.query(`UPDATE actor_connector_settings SET ${set.join(', ')} WHERE connector_id = $1`, values);
    return await ownerSwitch(s, id, { now });
}

/** The person's own switch for one connector. `enabled` null means: the connector's default. */
async function setPersonSwitch(s, requester, id, enabled, { now = Date.now() } = {}) {
    const at = new Date(now).toISOString();
    if (enabled == null) {
        await s.db.query('DELETE FROM actor_person_connector_settings WHERE requester = $1 AND connector_id = $2', [requester, id]);
        return null;
    }
    await s.db.query(
        `INSERT INTO actor_person_connector_settings (requester, connector_id, enabled, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (requester, connector_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
        [requester, id, enabled === true, at],
    );
    const row = await s.db.maybe('SELECT enabled FROM actor_person_connector_settings WHERE requester = $1 AND connector_id = $2', [requester, id]);
    return row ? row.enabled === true : null;
}

module.exports = {
    CONNECTORS,
    CONNECTOR_IDS,
    CORE_TOOLS,
    RISK_WORDS,
    isConnectorId,
    /** Spending Vibes is paused (12-11): the agent page hides its Money section meanwhile. */
    spendingPaused: () => isPaused(BY_ID.get('money')),
    manifest,
    get,
    offMessage,
    capMessage,
    refusedIn,
    callsLeft,
    load,
    unknown,
    ownerSwitch,
    setOwnerSwitch,
    setPersonSwitch,
    dayOf,
};
