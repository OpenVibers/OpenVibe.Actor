# Agent run streams

`GET /api/v1/runs/:id` returns an `agent.run@1` snapshot. A task ID selects its latest run;
the returned `id` (`task-id~starting-event-sequence`) pins the run across retries.
`GET /api/v1/runs/:id/events` streams AG-UI with numeric SSE `id`, `event` type and JSON `data`.
Reconnect with `Last-Event-ID`. Keep-alive comments keep connections open; RUN_FINISHED/RUN_ERROR closes them.
Both endpoints use the task routes' actor.task.read, owner/delegation and rate/budget checks.

The owner switch is `agentRuns` in `actor.ai` (`/internal/config/actor.ai`); it starts off.
`ACTOR_AGENT_UI=1` or `0` pins it. Enable the setting after checking production; the stored setting then becomes
the site's default and can be changed live. The view remains in Shared.

Task events project into PostgreSQL under a per-run lock. The projection stores its exact sequence, titles, groups,
plan, sources and tool state, so restarts and concurrent readers replay identical events. Extra full redacted tool
results and arguments are stored separately from the existing actor.task-event body, preserving that contract.
Tools use a title table first; unknown tools use a cached, bounded small-model request through OpenVibe.Exchange,
with only the redacted tool and target. If no small model or credentials are available the title is “Performed an action”.
Result events retain full redacted output and carry a one-line summary. Web results provide deduplicated HTTPS sources
with titles. Historical clipped outputs cannot be recovered. Approvals emit ov.approval with the existing review link.

Grouping, one-line summaries and step status are carried in `metadata["ov.step"]`; the reserved `metadata.ov`
contains the contract's title, kind, sources, attachments, cost, needs_you, product and ref fields.

## The one agent system's shape (`agents.run@1`, `agents.step@1`)

The same run also answers in the Contracts shape every agent product uses (OpenVibe.Contracts `docs/agents-runs.md`
maps Actor's `tasks`/`task_events` field by field):

- `GET /api/v1/runs` — the person's own runs, newest first (`limit`, `before`, `status`, `agent`), `{ runs, next }`.
  A run is `agents.run@1`: `id`, `owner`, `agent { id, name?, product: "actor" }`, `parent_run`, `budget` (USD and
  the timeout in seconds), `status` (`planning|running|waiting|done|failed|stopped`), `created_at`, `updated_at`,
  `result_summary`, `cost`, and `model` (`{ id, source?, name? }`: the chip's chosen model id, who pays for it —
  `openvibe` credits, `keys` the person's own key, `machines` their computer, `plans` a signed-in plan — and the name
  it showed, kept from the turn through follow-ups).
- `GET /api/v1/runs/:id` — the older `agent.run@1` snapshot stays the default. A reader asks for the new shape with
  `Accept: application/vnd.openvibe.agents.run+json` (what `openvibe-sdk/agents` `runs.get` sends) or
  `?shape=agents.run@1`.
- `GET /api/v1/runs/:id/steps?after=N` — the task's own event log as `agents.step@1`, one entry per output event
  (`run_id`, `seq`, `kind think|tool|message|child|file`, `text`, `tool_call`, `result`, `started_at`, `ended_at`),
  `{ run_id, steps, next }`. `seq` is the task event's own and is never renumbered, so `after` is the same cursor a
  reconnect uses.

All three are read-only and use the task routes' `actor.task.read`/`actor.task.list`; only the person's own Network
token (or this site's session) is accepted, and anyone else — including an app's own token — gets the same 404 as a
run that does not exist. Actor's task row keeps the chip's model source and name alongside its id (migration 0092).
The event log splits a tool call and its result into two entries; both become `kind: tool`, the call's entry has
`tool_call`, the result's has `result`.

### Conversations (talking to your Actor from any site)

The menu, openvibe.chat and every site talk to the person's Actor through Network's `/api/frame/runs`, which uses
these routes with the person's own Bearer (2026-11-15: the old Vibe character is gone; your Actor answers):

- `POST /api/v1/runs { text, agent?, idempotency_key? }` — a new conversation with the person's Actor (or one of
  their own `agt_` agents). `201` with the conversation's run; the same `Idempotency-Key` answers `200` with the
  same run. A body with `skill` is still the catalogue's skill run.
- `POST /api/v1/runs/:id/messages { text, model?, engine? }` — the next turn, from the conversation's newest one (as
  typing it on openvibe.actor does); `409 agents.run.busy` while a turn is still working. `202 { ok, run }`. `model`
  says one of three things: absent, no change (the conversation keeps its model, also when `engine` changes the way it
  is worked: an engine named without a model runs the kept one); `null` or `openvibe/auto`, Auto (the pin is dropped,
  the engine's model with it); an id (bare or the chip's `{ id, source?, name? }`), a swap. A named `model` is the choice: an engine that
  takes a model runs it, whatever `engine.model` came with it (on a new run too, so a launcher's model and the chip's
  engine are one choice), and the turn runs the model the run's `model` names. Anything else is `422 agents.run.model`.
  A run names a `model` only when it runs it: Auto, a private run of Actor's agent (the open model on OpenVibe's
  server) and a run pinned to another agent system name none; its `source` and `name` are the ones the turn kept with
  that model, and an engine's own model has neither. A retried start with the same `Idempotency-Key` is
  matched on the engine as it was sent, before the named model is applied to it.
- `POST /api/v1/runs/:id/stop` — stops the turn under way; the conversation stays.
- `?conversations=1` on the list, `?conversation=1` on `GET /runs/:id` and `/runs/:id/steps` — a run is a whole
  conversation: the first turn's id, `kind: "chat"`, `title` (the first message), `turns`, `preview`
  (`{ text, from, at }`), `url`, the newest turn's state (a finished turn is `waiting` for the person's
  `message`), and the cost of every turn. Its steps open each turn with the person's message (`from: "person"`),
  then the turn's own steps (`from: "agent"` on messages); `seq` is the turn's place × 1,000,000 + 1 for the
  person's message, + 1 + the event's own number for each step, so one `after` cursor reads the whole
  conversation. Any turn's id reads the conversation it belongs to. The plain list still lists every turn.
