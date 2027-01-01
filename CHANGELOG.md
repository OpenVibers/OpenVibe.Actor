# Changelog

## Unreleased — a pinned run keeps its idempotency key (plan 254)

- **`POST /api/v1/me/agents/:id/run` with `blueprint: "bp_…@N"` takes `idempotency_key`** (8 to 128 of
  `A-Z a-z 0-9 . _ : -`), for Link's `agent run` retrying after a lost reply. The key, for that agent, names one run of
  that pin with that input: the same request again, or two sent at once, answers 200 with the first run and the version
  it ran, and starts no second; the same key with another input or pin is `409 actor.idempotency.conflict`; a key that
  is not one is `422 actor.task.invalid`; nothing runs on either. The match is on the request as sent, not on the prompt
  made from the agent's notes, so words changed since, or an install moved on since, still return the first run. The
  replay is answered before the run budget is counted. Also across midnight UTC: every keyed task creation first locks
  its (requester, key), before the day's spend rows, so a retry just after midnight waits for a send just before it and
  answers 200 with that run, instead of counting it in the new day (`429 actor.agent.limit`) or inserting the key twice.
  Without `blueprint` the key is ignored, as before. Test: `test/agent-run-pinned-idempotency.test.js`.

## Unreleased — taking an installed Expert's update at the price shown

- **An update says what it costs, and the yes holds to it (plan 254):** `/me/agents/:id/update` (linked from the
  waiting line on the agent's Trust tab) shows the version that waits, what it may do with the new asks marked New, and
  that version's price a run (the same words as its Expert page). The form carries the version and the price; both are
  read again right before the move, and a newer version published since, a price that moved or a price that could not
  be read shows the screen again as it is now, with nothing moved. With prices on, a price that cannot be read (Exchange
  down when the screen opens and at the yes) is no quote, never "no price": the screen says so and offers no Update, and
  no yes moves the agent until a price is read and shown. `GET /api/v1/agents/:id/install` adds `pending_price` and
  `pending_price_status` (`priced`, `off`, or `unavailable`; null when nothing waits); `POST
  /api/v1/agents/:id/install/update` takes `price` (that object) and answers `409 actor.blueprint.price_changed` with the
  price as it is now when it is not the one carried, or `409 actor.blueprint.price_unavailable` when prices are on and none
  could be read. With `ACTOR_EXPERT_PRICES` off (the default) nothing is priced and a yes carries none, as before.
- **A newer version still waits after a yes to an older one:** `blueprints.update` now keeps the newest published
  version pending when it moves an agent to an older one, as an install does, so a version published while the yes was
  read is never forgotten. Test: `test/expert-update-price.test.js`.

## Unreleased — a pause that could not be saved says so, and its wake does not go back a step

- **A lost pause is not hidden (plan 18, AW-06):** when a task pauses on a wait and the step it paused on cannot be
  saved (the checkpoint write fails or cannot be read back), the task now says so while it waits: "Its place could not
  be saved while it waits…". The attempt the wait wakes then stops as interrupted with that reason
  (`checkpoint-state.js` `unsavedPark`, a "check before you ask again" retry) instead of going on, quietly, from the
  step saved before the pause, which ran the paused turn again and waited again for what had already happened. What the
  saved step had started is checked against the task's event log, as at boot. Every wake (an event, "Wake now", a
  device answer, a cancelled wait, a deadline, also one held until the parking run let go) names the wait that ended, so
  a second wait whose pause was lost stops too, instead of going back to the saved pause on the first wait. A pause
  whose step could not be read back to check it is said as unchecked ("If it was not, it will stop…"), not as a stop
  the wake, finding it saved, would not make. Day runs already refused an unsaved pause and are unchanged; a step saved
  before checkpoints named their wait resumes as it did. A turn that waits on more than one thing at once (with
  `ACTOR_WAIT_PER_TASK` above 1) saves every wait in its step (`parked_wait_ids`), so the wake of any of them goes on
  from it, not only the wake of the last one. Test: `test/wait-park-unsaved.test.js`.

## Unreleased — a deleted memory takes the diary written from it too

- **Forget means forgotten, for the diary too:** deleting a note (on `/memory`, on an agent's page, by the token API)
  now also deletes the diary entries the night's tidy wrote from it and clears the night's copy
  (`actor_memory_tidy_runs.diary`); "Forget everything" takes every entry of that agent, edited or hidden by hand.
  Before, only the tidy's change notes were cleared, so a diary that retold a deleted note stayed in the account export
  until the person edited it. A diary entry now names the notes it was written from
  (`migrations/0113_actor_memory_diary_notes.sql`, one nullable column); an older entry goes when a deleted note of
  its agent is older than it. A note a full agent memory lets go of (the oldest, to make room) takes its diary too, and
  the daily sweep (`memory.scrubForgotten`) deletes an entry that names a note the previous release deleted beside this
  one, with the night's copy; the note an undone merge removed takes none. Test: `test/memory-forget.test.js`.

## Unreleased — every browser check runs wherever there is a Chrome

- **No test loads a browser library from a developer's folder:** `test/actor-page-chrome.test.js`,
  `test/onboarding-first-ask-chrome.test.js` and `test/share-gate-chrome.test.js` loaded Playwright from one
  workstation's home folder and skipped everywhere else, CI included. They now drive the Chrome on the machine through
  `openvibe-shared/browser-harness` (`test/helpers/chrome.js`: real clicks and taps, `eventually()` instead of fixed
  waits), with the same checks. `OV_SKIP_BROWSER=1` skips on purpose; `OV_REQUIRE_BROWSER=1`, now set in every CI
  lane, makes a missing Chrome a failure. The onboarding-browser job no longer installs Playwright.
- **Design-shot tools moved to `scripts/`:** `brain-shots.js`, `connections-shots.js`, `durable-shots.js`,
  `memory-shots.js` and `shots-v2-10.js` were last changed on 2026-10-30 and nothing runs them; they find
  `playwright-core` and the machine's Chrome now, and write to the temp folder by default.
- **Guard:** `test/no-developer-home-paths.test.js` fails when any file under `test/` names a home folder; sample
  paths in the computer tests use `/data/…` instead.

## Unreleased — a fixed tier stays fixed across a restart (item 98)

- **Restore keeps the tier the person fixed:** a checkpoint already saved `fixedTier`, but restoring it set it back to
  false, so a run whose tier was fixed (a fork's tier pick) came back after a restart free to change tier. It now
  comes back fixed. Test: `test/checkpoint-migration.test.js`.
- **What a person sees changes when that tier is gone:** a fixed tier that is not available on this server any more
  (after a restart, or a fork to a tier this server has no model for) now fails the task with
  `actor.model.unavailable`, saying which tier and why, instead of continuing on another tier. A fixed tier is also
  never escalated to another tier: a stalled step may only try another tool, and a failed check gets no tier rung.
  Test: `test/fixed-tier-resume.test.js`.

## Unreleased — an input says what it did, in desk.v1 (plan 47)

- **Desk receipts on `computer_input`:** every mouse or keyboard step an agent sends now answers a
  `link.desk-receipt@1` receipt, the desk.v1 contract in `openvibe-contracts` (checked against it before it is
  returned). Link's ack only says the input went out, so the receipt is `unverifiable` (sent, not checked) and never
  `confirmed`. A refusal that never reached the machine is `refused` with a desk.v1 code and a hint: `user_control`
  (the person has the screen or took the desk over), `session_ended`, `no_route`, `session_owned_by_other` or
  `control_denied`. Bot's or Run's own `delivery` decides; a code desk.v1 does not name gets no receipt.
- **A lost answer is never a refusal:** no answer in time, an answer still in flight, a failed upstream or a timeout
  has no receipt and says `uncertain: true` ("it may still have happened, so look before you send it again"). The
  machine's own no is passed on as before, since part of an input may already have run. A stopped task still ends;
  the runtime tool's own time limit (40 s, while Bot still holds the input for an approval) is a lost answer, not a stop.
- The same answer reaches the agents' tool, the runtime's tool and a desk on a desk host. The "did not answer in time"
  error of every computer command now says it may still run. Test: `test/desk-receipt.test.js`.
- **Take over is a receipt too:** while the person drives the task's desk, `computer_input` on either tool answers
  `refused` with `user_control` and its hint, not prose alone. It is checked again right before the send, so a take-over
  while the desk was readied still holds the click back. Before, the agents' tool did not check at all.
- **An already-ended desk host desk:** Run refuses it with "not running" before it sends anything. Actor now asks Run
  for the session's state: ended gets `session_ended` with the restart hint. A desk still starting, or a check that
  fails, keeps Run's own refusal.
- **The person's own input is the person's:** `POST /api/v1/tasks/:id/desks/:desk/input` now refuses a service or app
  acting for them (403 `actor.task.person_only`), as Take over already did, even one that started the task. Test:
  `test/computer-handoff.test.js`.

## Unreleased — take this page into your own browser (plan 129, off by default)

- **Take this page:** with `ACTOR_DESK_HAND_TAB=1`, the desk viewer on a task whose desk is on the person's own
  computer has a Take this page button. Actor reads the page open on that desk right then, gives the person an
  "Open <site>" link for their own browser, and tells the run to leave that page to them. It is
  `POST /api/v1/tasks/:id/desks/:desk/take-page` under `actor.task.create`, for the task's own person only (never an
  app or a service acting for them).
- **Nothing is handed over** when the desk cannot be read, it has no web page open, the address holds a key, a code
  or a sign-in (also a short one, named so in the address: `code=`, `otp=`, `sig=`, `client_secret=`), the task
  ended while the desk was read, or the run cannot be told. Pressing again then tries again.
  Two presses at once, or a press again later, tell the run once and give the same page; once the agent used the
  desk's page again after it was told, a press tells it again.
- The button is offered exactly when the route would take the page, also in a view brought back with Reopen. An
  answer that comes after its view was closed does not land on a newer one.

## Unreleased — take back a shared photo or location (plan 166)

- **Take it back:** an answered photo or location request on `/me/approvals/:id` says what was shared (one photo, or
  the approximate location to about 1 km unless precise was asked for and chosen) and has a Take it back button. It
  deletes the photo from OpenVibe.Media and its link, or erases the location from the request, marks when, and tells
  the asking run, if it still works, to stop using it. If Media cannot delete the photo, nothing changes and the page
  says so. The same is `POST /api/v1/me/approvals/:id/revoke` under `actor.approval.decide` for Link; its answer says
  whether the run heard it (`run_told`). Migration `0104_device_answer_revoke.sql` adds `answer_revoked_at` and
  `answer_revoke_told_at`.
- **A run that is not working when it is taken back:** the engine checks before a resumed run takes its queued wake.
  An answer taken back after it was queued is not delivered (the run is told it was taken back), and a taking-back
  the run has not heard yet is said first. Taking it back again tries again to tell a run that has not heard it.
  A taking-back that comes after that check, while the run is still starting, is held for the run and heard at its
  first turn: words steered at a starting run (the chat composer's too) now wait for it instead of being refused.
- **One photo per request in Media:** a second upload to the same request is refused before it is stored, and a
  photo stored by an upload that lost a race is deleted again, so every kept photo can be taken back.

## Unreleased — a restart mid-turn keeps the person's choices (plan 59)

- **Restart test:** `test/resume-keeps-choices.test.js` stops the worker inside a tool call. Before the stop, the
  turn had picked a model, run in mode best, had its own budget, and asked to approve an action. The model layer is
  Actor's own with OpenVibe.AI's router on, over a stand-in AI that prices each call. After a new process resumes the
  task, the test checks that:
  - every call that leaves the process names that model, for the person, and is made at the best tier;
  - the budget is the one the person set; the spend is what was spent before the restart plus what each resumed call
    cost, and the resumed calls stay inside what the budget had left;
  - the same single approval is still pending, was not asked again, and its action has not run;
  - the model is still told that the action waits for the person.
- **One step, one card:** a step the run asks approval for again while its first card still waits (the model retries
  the same note, typically after a restart) gets that card back, not a second one and no second notice. Only the same
  task, kind, target, words and input count as the same step; anything else asks anew. No change to who may decide.
- **A restart no longer widens a code-mode run's tools:** a resumed or forked run in code mode offered its script every
  read the registry had, so a turn limited to some tools (`tools`) got the others after a restart (the person's memory,
  a paid web search), and a fork that took a read tool off got it back. The checkpoint now keeps the names of the reads
  behind tools_code, and the resume offers at most those, within the turn's `tools` and without the fork's removed
  tool; a checkpoint from the previous release is bounded by the turn's `tools`. The fork form now lists those reads
  too, so the owner can take one off (before, it offered only the allow-list and refused a read on submit).
  A fork goes on in code mode when its checkpoint names those reads: the fork's own row names no engine, so it used to
  start with no tools at all (taking `lookup` off also took `calculate` and `convert` away). A fork from a checkpoint
  of the previous release still gets no reads, never more than it had. `test/resume-code-mode-allow.test.js`.

## Unreleased — a run header on a phone that never covers the plan (plan 247)

- **Run header:** on a phone (up to 760 px), a task that is still running or waiting shows one line under the site bar
  with its state, what it has cost of its budget and Stop (for its owner only). It stays at the top while you scroll and
  follows the live state and cost. It sits in the page's flow, and a plan step or evidence item brought into view lands
  below it, whether the site bar is showing or tucked away. Wider screens keep the task head and the outcome card's
  Cancel. Test: `test/task-run-bar.test.js` (server markup, and headless Chrome at 390 and 1280, dark and light).

## Unreleased — an old attempt no longer ends a task a newer one took over (plan 18, AW-06)

- **Stale runs are fenced at their end:** a run now carries its attempt (the task row's `resumes` when it started) on
  every state it writes. Once a newer attempt of the same task has started (a restart elsewhere, a wait that ended, a
  Day answer), an older run that is still finishing writes no state and no end: no "done" or "failed", no end event,
  no notice to the person, no trigger card or mail reply, no Day state, no webhook, no fabric report and no receipt.
  The newer attempt is the one that moves and ends the task. The end event and the row are fenced in the statement
  that writes them (`store.appendEvent` and `store.updateTask` take an optional `attempt`); the other steps check
  again right before they go out, and each refusal is logged. A row from before resumes were counted is attempt 0, as
  before. A wait that ends while a run is writing its end no longer starts the task again: once the end event is out
  under its attempt, the end goes out whole and the wake finds the task ending (`store.requeue`, under the row's lock),
  where before the task ran a second time and ended twice. No new setting, no migration.
  Test: `test/task-end-stale-attempt.test.js`.

## Unreleased — a routine's versions and its repair on the agent's Teach tab (plan 310)

- **Its routines:** the Teach tab lists each routine the agent's Link replays, with every version newest first: waiting
  for you, approved, or in use, when it last worked, its steps, and for a repair the one match it changes. A version
  that waits has an **Approve** button. Pressing it twice is one approval.
- **Repair:** after a step stopped as not found or ambiguous, the tab offers **Use what worked in vN** (the match is read
  on the server from that earlier version, which must be approved, older and have worked) or a selector you write.
  Either one makes the next version, which waits for Approve. The same repair sent twice is one version, and a run that
  worked after the page was shown turns the form down. A failed read says so on the tab and is never shown as "no
  routines". Buttons are 44 px tall at 390 and 1280 px, and long selectors wrap. Test: `test/teach-routines-page.test.js`.
- **Migration renumbered** from `0092_actor_routines` to `0105_actor_routines`: main already has a `0092`
  (`task_model_source`), `0097` to `0099` (`actor_spans_answer_room`, `actor_day_usage_counts`,
  `actor_day_ask_answering`) and `0100` to `0102` (`assignment_grants`, `actor_feed_approvals`,
  `actor_feed_approval_tasks`), and the migration runner refuses two migrations with one number.
- **Only the version in use is repaired:** a repair form (or API call) sent after a later version was approved is
  refused (`409`, "look again") instead of making a version out of the replaced one's steps, and a late stop of a
  replaced version offers no repair. A routine named `.` or `..` is refused (its address would lose that segment, so it
  could never be approved). A routine whose versions went while the tab was read is left out, not a server error.
- **Two identical repairs at once are one version:** a repair now carries its identity (`repair_key`, the sha256 of its
  document without the version number) under a unique index. The insert checks it in the same statement that takes
  the next number, so a second press that arrives while the first is being kept gets the first's version, not a v3.
  Tests: `test/teach-routines.test.js`.
- **A routine keeps only the fields Actor reads:** a step with any other field (a fill step's `value`, say) or a routine
  with an extra field is refused (`422`) before it is stored, so a typed password never reaches the table, the API or
  the account export. A fill step names its input; the text typed is never kept.
- **Each version says its own site:** every version on the Teach tab shows its origin, and one that waits on a site other
  than the version in use says so beside its Approve. The routine's line shows where the version in use runs.
- **Ten routines a page:** the tab shows ten routines, latest first, with **Older routines** and **Newer routines**
  links (`?routines=2`). No routine, and nothing waiting on one, drops off the tab. Approve and Repair go back to the
  page they were pressed on. Test: `test/teach-routines-page.test.js`.

## Unreleased — approved routines keep every version, and a stopped step is repaired by the person (plan 310)

- **Routine versions:** `POST /api/v1/me/agents/:id/routines` keeps one version of a routine the agent's Link replays
  without a model (the Link computer plugin's browser `routine`). It is kept as proposed until the person approves it
  (`…/routines/:name/:version/approve`, the person only). A version never changes after that. Its digest is the Link's
  own revision id, and the same number with other steps is refused (`409`), so an earlier version that worked stays.
- **Receipts:** `…/:version/receipt` takes a run's masked receipt. `done` marks the version as worked. A hold keeps only
  its reason, its step, the candidate counts and the tries, never an input value or page text.
- **Person-approved repair:** after a `not_found` or `ambiguous` stop, the answer and `GET …/routines/:name` offer a
  repair of that one step, with the match an earlier version that worked had for it. `…/:version/repair` (the person
  only) makes the next version with only that step's match changed. It waits for their approval, and nothing repairs
  itself. Migration `0105_actor_routines`; the rows go with the person's export and deletion.
  Test: `test/teach-routines.test.js`.

## Unreleased — giving a desk back is the person's own act (plan 21, DESK-01)

- **Give it back as yourself:** Give it back on a task's desk (`…/giveback`, `…/desks/:desk/hand-back`), Give back on
  /you (`POST /api/v1/me/actor/computer/back`) and answering a sign-in Ask now reach OpenVibe.Run with the person's
  own Network sign-in, not Actor's `svc:actor` token, and without `X-OV-Subject`. Without that sign-in (a Dock token,
  an expired session) nothing is sent: 401 `actor.task.sign_in` and the person keeps the desk; a service acting for
  them is refused earlier on a task's desk by main's `403 actor.task.person_only` (#930). This is what lets Run turn on
  `RUN_SESSION_GRANT_OWNER_ONLY`. Opening a new desk still grants it to the agent
  through the service token. A self-hosted Actor's owner token (`ACTOR_OWNER_TOKEN`) is not a Network sign-in: a give
  back made with it is refused the same way and the token never leaves the Actor. A sign-in Ask's answer (main's checked
  screen, AW-02) is refused before the Ask is taken, so nothing is saved; a sign-in Run refuses at the hand-back keeps the
  saved sign-in and says to sign in again. Tests: `test/desk-giveback-own-signin.test.js`, `test/actor-day-screen.test.js`.

## Unreleased — calls left today, in the chat (plan 380)

- **Calls left today:** when a run's connector call was refused (the connector is off, or its daily limit is used up),
  the finished turn now shows its person a short box: which connector was not used, how many calls they have left today
  of every connector the owner gave a daily limit ("2 of 3 left", "none of 4 left"), that the counts start again at
  midnight UTC, and a link to Settings → Connectors. It shows only to the turn's own person (never on a shared view),
  and only on a turn that had a refusal. Nothing is turned on and no limit changes. Test: `test/connectors.test.js`.
  A refusal is the one Actor's registry wrote: it marks the step beside the event (off the wire), so a tool or a
  connected server whose error uses the same words shows no box.

## Unreleased — every model a run used stays on its receipt (plan 249)

- **Model switches keep their evidence:** a turn's receipt (`tasks.receipt`) now lists every model the run used, in
  the order each was first called, with its rungs, calls, tokens, dollars and seconds (`models`, at most 20, always with
  the model that wrote the answer; how many models were left off is `models_more`). Before, it named only the last model, so a run that switched mid-way (a fallback, the
  person's key, their computer) hid the earlier ones. `model` is still the one that wrote the answer, and the answer
  step (agents.step@1) is unchanged. `GET /api/v1/me/usage` now gives each model its own share of a task instead of
  putting the whole task on the last model; older receipts count as before.
  With a long run's folded calls (`server/runtime/receipt-calls.js`), a folded total counts as the calls it stands for;
  calls folded into a total that names no model count in the totals only. Test: `test/model-switch-receipt.test.js`.

## Unreleased — the agent is told the calls left today when a limit refuses it (plan 380)

- **Calls left today, for the model:** when a connector call is refused because the person used up its daily limit,
  the error the model gets back now ends with the calls left today of every connector the owner left on with a limit
  ("Calls left today: OpenVibe search none of 1; Files 3 of 4. Counts start again at midnight UTC."), so the agent's
  reply can tell the person. The counts are read just after the refusal, on the same UTC day, for that person only;
  a connector off for everyone, or one this run cannot call (the person turned it off, or it is off until they turn
  it on), is left out. When the counts cannot be read, it says so and never says "none left".
  A refusal because a connector is off is unchanged. Test: `test/connectors.test.js`.

## Unreleased — copy a file from one of your computers to another (plan 129, off by default)

- **`computer_copy_file`:** an agent can copy one file of up to 256 KB, text or not, from one of the person's computers
  to another. It reads the file through Bot in 64 KB pieces with the `fs` read, then writes it once on the other
  computer with the `fs` write in create mode, so it never replaces a file. The model never sees the file's bytes: the
  answer gives only where the file went and its size. Approval works as for `computer_write` (kind `computer.write`,
  and one exact copy may be always allowed); at level "ask" the person approves the write on that computer.
- **Nothing is written** when a read fails, comes back short or says no size, when the file changes size between
  pieces, when it is larger than 256 KB, or when the task was stopped during the read; a size that is not a number
  counts as no size. A short write says the copy is not whole.
- **A write whose outcome Bot cannot vouch for** (it expired, Bot answered 5xx or something that is not its answer, the
  reply was lost, or the machine took it without saying how much it wrote) is reported as perhaps already there, with
  `uncertain: true`, never as not written: the agent looks before it copies again. Only Bot's refusal before sending
  and the machine's own no say nothing was written.
- **Off by default:** `ACTOR_COMPUTER_FILE_COPY=1` offers it. With the switch off, the tool is not in the list, and a
  call that names it anyway sends nothing. It is in no Day lane and not in the old runtime.
- **Compact desk tools (plan 255):** with `ACTOR_DESK_TOOLS_COMPACT=1` it is one short line like the other computer tools,
  and `tool_details` gives its input, that one exact copy may be always allowed, and that its content is never kept.

## Unreleased — run an installed Expert by its version (plan 254)

- **`POST /api/v1/me/agents/:id/run` takes `blueprint: "bp_…@N"`**, the version `GET /api/v1/agents/:id/install`
  names, for a caller that runs an Expert when asked to (Link's `agent run`, next). The run starts only while the
  agent's install is still that version of that blueprint and the agent is the row its prompt was made from, both read
  under lock in the run's own transaction: a version moved on answers 409 `actor.install.version_moved`, a change as it
  started 409 `actor.agent.changed`, another blueprint or an agent made by hand 404 `actor.install.not_found`, a bad pin
  422 `actor.install.pin`, and none of them runs anything. The answer names the version it ran. Without `blueprint` a
  run is as before. Test: `test/agent-run-pinned.test.js`.

## Unreleased — the trace marks a call whose token limit was raised (plan 258)

- A model call whose thinking used its whole token limit with no answer is asked again with more room (#905). The
  task's Trace fold now marks that call in words: it answered, it still gave nothing, it was not asked again, or the
  second call failed, with the raised limit ("asked again with 9,096 tokens"). A call with no answer is in the
  fold's count ("4 calls, 1 with no answer") and uses the warning colour. The trace API and the account export carry
  the same two fields, `answer_room` and `room_tokens`.
- Every place that writes a model call's span passes it: the loop's calls, the check, the judge, the understand pass
  and the challenge. Migration 0097 adds the two columns (a code and a number, no text). Older spans have no mark.

## Unreleased — an old attempt no longer writes over a newer one's checkpoint (plan 18, AW-06)

- **Stale attempts are fenced:** a run's checkpoint write now carries its attempt (the task row's `resumes` when it
  started). Once a newer attempt of the same task has started (a restart, a wait that ended, a person's answer), an
  older run that is still finishing writes nothing (neither its own step nor a step edit made on it), so it can no
  longer replace the step the newer attempt resumed from or hide an action it started. The task row is read
  `FOR SHARE` in the same statement as the write, and the refusal is logged. A caller that names no attempt writes as
  before. No new setting. Test: `test/checkpoint-stale-attempt.test.js`.
- **A wait that ends while its run parks:** an event, a "Wake now" or a deadline that ends a wait before its run has saved
  the step it parks on no longer counts the newer attempt at once (the fence then refused that step, and the woken task
  failed with "The saved step of this task could not be read"). The engine counts it once that run has ended, without
  holding the caller. Test: `test/wait-wake-while-parking.test.js`.

## Unreleased — computer_batch: a few computer steps in one turn, off by default (plan 255)

- **One turn, one answer:** with `ACTOR_COMPUTER_BATCH=1` (off by default; nothing is on in production) the agent loop
  offers `computer_batch` beside the computer tools. It runs up to 6 steps with the task's own `computer_*` tools in
  order and answers once with every step's result and evidence id, so a short known run (open, read, click, read) costs
  one model turn instead of four. Each step is the same registry call a direct call makes: the run's rules, the chat
  card, the approval gate and the connector's daily count. Each acting step gets its own started mark and checkpoint
  before it starts. The first step that fails, is refused or waits for the person ends the batch, and the steps after
  it do not run. A Stop between steps ends it there. The loop detector and a tool marked down hold inside a batch.
  Typed text is redacted from a step's event as it is for a direct call.
- **Restarts:** a restart inside a batch asks the person about the one step that had started, unless the task's own log
  already holds that step's result (plan AW-06): each step's result carries its outcome under the step's own call id,
  and both the resume and boot recovery at the cap read it there, so a finished step is settled and never asked about
  again. "Run it again" runs only
  that step, through the gate again; the batch itself is never run again. It is not offered to sub-agents, in a day
  lane, on a turn that named its tools, after a fork that took it off, or on a resume once the switch is off.
- **With compact desk tools** (`ACTOR_DESK_TOOLS_COMPACT=1`, also off by default): a computer tool's input comes only
  from `tool_details`, so where `tool_details` is offered the batch tells the model to load each step's tool with it
  first, on a fresh run and on a resume.
- **A batch that only reads** (for example two `computer_list` steps) gets no started mark, the same as a direct read.
  A restart inside it asks the person nothing, and the run goes on from the checkpoint it had. A batch with any step
  that acts is still marked before its first step.
- **See it work's replay** keeps one still for each step of a batch, and none for the batch's own result. That extra
  still never showed in the replay, and it counted against the task's 120 stills.
  Tests: `test/computer-batch.test.js`, `test/computer-batch-stills.test.js`.

## Unreleased — what you told your Actor, in the order it reads it (plan 55)

- **Steer queue on /you:** while your Actor works, the Now card lists what you told it that it has not read yet,
  numbered in the order its next step reads it, each with a Remove button (`DELETE /api/v1/me/actor/messages/:id`).
  Only an unread message can be removed: one a run has read answers 409 `actor.day.message_read`, a second press or
  someone else's id 404. A message removed while a run is starting never reaches it (the start locks and re-checks
  the messages it read, and tries again on the next tick). Test: `test/actor-you-queue.test.js`.
- **Read stays read:** a message now records when a run read it (`read_at`, migration 0094). "Read" was only its task,
  and pruning a task after 30 days cleared that, so a message read a month ago came back as waiting, removable and fed
  to the next run again. More than 50 waiting: the count is all of them and the rest are named, none of them is shown
  as told. On the page, a refresh drawn before a later Remove no longer draws the removed message back, and "You told
  it" shows once a run reads a message from the queue. Tests: `test/actor-you-queue.test.js`,
  `test/actor-you-queue-chrome.test.js`.

## Unreleased — a run's own reads and actions on its page (plan 18, AW-06)

- **Per-session account:** a finished or waiting task's details page (`/tasks/<id>?view=details`) now shows its owner
  "What this run read and did": the finished tool reads and actions its newest checkpoint credits to this task (a fork
  is its own task), split by attempt when it was picked up again. A replayed step is counted once; a fork's inherited
  work and work whose run is not known are named apart, never counted here; a checkpoint that does not open says so.
  Owner only, nothing in the API or the Vibe delivery changes (`platform.task@1` and `chat.vibe-deliver-request@1`
  allow no new field). Test: `test/session-account.test.js`.
- **Never a full count it does not have:** an action the newest checkpoint holds as started but not returned (a stop or a
  cancel inside it) is named as one whose outcome is not recorded, never read as "0 actions"; a record cut at its
  1,000-entry cap or begun after the run started (`seen_partial`, kept in the checkpoint) is shown as "At least …", and
  the resume line says "at least" too. Tests: `test/session-account.test.js`, `test/checkpoint-attribution.test.js`.
- **Settled by the task's own record, as boot recovery settles it (#886):** before naming a started action as unrecorded,
  the page reads the task's event log the way boot recovery and the resume do (`store.actionOutcomes`). One that
  finished is counted as done by the attempt that started it, one Actor refused before the tool ran is not counted,
  one that ended in an error, a timeout or a wait for the person is named as "ended without a clear result", and an
  older result of a reused call id settles nothing. A log that cannot be read settles nothing. Test:
  `test/session-account.test.js`.

## Unreleased — a task waiting for your yes is not done (plan 61)

- **One item for one decision:** in the Action Center feed (`GET /api/v1/actions`), a coding task that the engine
  stopped at its approval no longer shows as a done item. The row says `succeeded`, but nothing has run: its result
  names the approval and was never checked. The task is now listed once, as its pending approval (bucket `waiting`,
  approve, decline or open). That item carries the task's cost and step count, and a `step` that names where the
  worker stopped ("Stopped at: Start a coding task on your machine in … Nothing has run yet."). The queue's waiting
  count is one per decision. Once the approval is approved, declined or expired, the task is its own item again. A
  task whose answer only mentions an approval, a failed task, and an approval for another task are left as they
  were. Test: `test/actions-approval-stop.test.js`.

## Unreleased — the chat's Now strip says what a run has cost (plan 247)

- **Cost in the Now strip:** each running task in the strip at the top of the chat (`/chat/:id`) now says what it has
  cost of its own budget ("$0.0042 of $0.50"), between its title and its state, beside Stop; a phone keeps the spent
  part on the one line. A run not metered yet reads $0. Its refresh drops an answer that comes back after a newer one
  was shown, so the cost and step never step back.
- **Steps below the strip:** a turn, the run card or one of its steps brought into view lands below the head and the
  strip instead of under them (the strip's measured height). Test: `test/chat-now-cost.test.js` (server markup, and
  headless Chrome at 390 and 1280, dark and light, with a refresh held back until a newer one was painted).

## Unreleased — why each model call ended, on the task's receipt (plan 249)

- **Every call says why it ended:** each model call on a task's receipt (`tasks.receipt`) now has its tier, its model,
  the rung that paid and why it ended: `answered`, `tool_calls`, `refused`, `cut`, `no_answer`, or for a call that
  threw `unavailable` (rate limit, outage, spent free allowance), `cancelled` or `error`. The receipt lists the last 40
  calls in order as `calls` (`calls_more` counts earlier ones, the folded ones too). A call that threw counts in no
  total, as before; at the 500-call cap it goes through the same fold as any call (`runtime/receipt-calls.js`), so a
  failure never pushes a counted call off the receipt, and it folds only with other failed calls.
  Receipts written before this change list nothing.
- **Step-up after a failed check:** the call whose answer the check turned down reads `failed_check` (on the step-up,
  on the plain revision pass, and the last answer before the task fails), always the call that wrote the answer's
  words, never a later reflection that gave nothing; the step on the page names that call's model and says so: "The check turned down the answer from
  <model>. Tried a stronger model for this step (from smart to best)." The free allowance running out before the
  person's own key or computer answers shows as an `unavailable` allowance call. Nothing is switched on or off.
  Test: `test/call-ends-receipt.test.js`.

## Unreleased — pick up a desk run on another placement (plan 129)

- **Resume or fork a desk run:** the task page of a desk run that was stopped (paused) or interrupted by a restart
  shows "Pick up this desk run": Resume goes on from the newest saved step that did not stop mid-action, Fork starts
  from the step picked. Either one is a new task with its own budget; the old task stays as it is. A placement picker
  lists the seven typed placements (a browser, apps, a whole desktop, an app you have open, a terminal, no computer,
  another agent's computer). The one the run had is picked; one the run had no tool for is greyed out with the reason,
  and "an app you have open" and "another agent's computer" say "Not here yet." A placement only takes tools away
  (a terminal drops the desk tools, no computer drops every computer tool) and the new run is told where to go on.
  Owner-only, same-origin, a plain form. Off unless `ACTOR_DESK_PICKUP=1`, and it needs checkpoints. Test:
  `test/desk-pickup.test.js`.
- **Before a run that can act again:** when an action was done after the chosen step, or was still running when the
  run stopped, Resume and Fork first list those actions and start only on "Start it anyway", as the fork dialog warns
  (which now lists a running action too). A saved step that cannot be read refuses (503) instead of falling back to an
  older one, and the same pick-up or fork form sent twice starts one run.

## Unreleased — main is green again: the home's size budget and the /you browser tests

- **Size budget:** `test/perf-budget.test.js` read the home's tools from the live OpenVibe.Tools, so the measured size
  followed production (17.5 KB brotli when it did not answer in a second, 18.0 when it did) and failed main with no
  change here. It now serves a recorded copy of the catalog (`test/fixtures/tools/openvibe-tools-catalog.json`, the
  34 tools of 2026-12-24) and measures the page as `https://openvibe.actor` names itself, not a random port. The page's
  commit id alone still moves it between 18.0 and 18.1, so the HTML brotli budget is 18.5 (was 18).
- **First page load:** a fresh test server minifies each shared file on its first request, so the first `/you` takes
  5 to 13 s. `test/actor-you-errors-chrome.test.js` and `test/actor-page-chrome.test.js` give a page load 30 s; each
  step still has 10 s. `test/chat-canvas-scroll-chrome.test.js` met the same cold start on its first `/chat` (its events
  request came 15 to 17 s in, against 8.5 s): page loads and that first events response have 30 s, each step 8.5 s.

## Unreleased — reopen a closed desk view (plan 129, undo close)

- **Reopen:** closing the desk viewer (Close or Escape) never closed the desk, but it left no way back to it, and a
  person who closed it while driving left Actor waiting with nothing on screen to say so. Now a small bar offers
  **Reopen**, which brings the same desk back in the same hands: still driving (without a second take-over step on the
  task) or watching. Closed while driving, the bar says Actor waits and stays until used; closed while watching, it
  goes after 10 seconds. Stop offers nothing to reopen, and a desk that ended meanwhile says so.
- **Reopen follows what Actor confirms:** a take-over or hand-back that answers after the view was closed changes the
  offer, never a view opened since; Stop's late answer closes only its own view. Reopen asks Actor first: the very desk
  that was closed, still the person's, or it says the desk ended or was replaced. Private typing in a lesson stays on
  across close and Reopen.
- **Reopen holds when Actor is slow, fails or the page changes:** a pressed Reopen is no longer dropped by the watching
  offer's 10 s end while Actor is asked. A Stop that fails (an error or no answer) stopped nothing, so the view stays
  and says so, and a view closed meanwhile is offered back. After moving to another chat in place, Reopen brings back
  the desk Actor still lists instead of saying the task ended.

## Unreleased — computer tools in one line, their details on demand (plan 255)

- **Compact desk tools (off by default, `ACTOR_DESK_TOOLS_COMPACT=1`):** the `computer_*` tools reach the agent loop's
  model as one short line each, without their input schemas, plus `tool_details`, which loads one of them just before
  it is used: its full input, the approval gate's answer for each of its actions (read from `agents/actions.js`, with
  whether the person may allow that step for good), the always-ask floor, the level the person sets on the machine,
  this run's own settings and rules for that tool, and what is kept (the task's steps for 30 days, and what that tool
  keeps beyond them: a screen picture held in memory for an hour, the browser profile's sign-ins). Only tools offered
  to the task are described. A task that never touches a computer no longer carries those schemas on every turn. A
  code-mode task resumed from a checkpoint saved before the switch gets tool_details back beside its hidden computer
  reads (or, on a turn whose allow-list leaves it out, those reads in full), so it never names a tool it cannot call.
  Test: `test/desk-tool-details.test.js`.
- **The older runtime too:** with the same switch, the `openvibe-runtime` adapter (`agents/tools.js`) offers the same
  short lines and its own `tool_details`, describing only the computer tools that task is offered. The approval answers
  come from the gate that runtime really asks: it asks before every call, so its `computer_list`, `computer_read` and
  `computer_screen` say they go to the gate, where the loop's say they do not. Test:
  `test/desk-tool-details-runtime.test.js`.

## Unreleased — the task says when Actor raised a call's token limit (plan 258)

- **A raised limit is said:** when a model's reasoning used its whole allowance with no answer and Actor raised the
  call's token limit, the task's steps now say so in one note: the limit it had, the limit it was given, and whether
  the model then answered. When even the second call gave nothing, the note says that plainly (a warning on the task
  page, and both calls count in the cost); when the budget could not pay for the second call, it says that instead;
  when the second call failed (the provider answered an error or timed out), it says that, and that the first call
  counts in the cost.
  The Run API and the run stream read the note as a Thought. A call whose limit was not raised, or a stopped task, adds
  nothing. The note names the limits the provider was really sent (a reasoning model's 6,024 and 10,120, not Actor's
  own 5,000 and 9,096), and the calls are counted before it is written, so a note that cannot be stored loses no cost.
  Test: `test/answer-room-notice.test.js`.

## Unreleased — a retried work log line is written once (recheck of #861)

- **Work log retries:** `POST /api/v1/me/actor/worklog` takes an idempotency key (the `Idempotency-Key` header or
  `idempotency_key` in the body, 8-128 characters). The log is append-only, so a double click or a resent request used
  to write a second line that could never be removed; now the same key from the same person answers with the line
  already written, and the same key for a different line is a 409. Without a key nothing changes. Migration 0093 adds
  the key column. Test: `test/actor-worklog.test.js`.

## Unreleased — a deleted memory takes the tidy's words with it (plan 19)

- **Forget means forgotten:** deleting a note (on `/memory`, on an agent's page, by the token API, or with "Forget
  everything") now also clears what the night's tidy kept about it (the merged text or the retire reason in
  `actor_memory_changes.detail`, which is in the account export), in one place (`memory.forget`) for every path. A
  change whose note was deleted says so and offers no Undo, and `tidy.undo` refuses it: before, it dropped the merged
  note and brought nothing back. A note deleted while the night's model call is out is no longer merged into a new
  note. `migrations/0106_actor_memory_forgotten.sql` cleans changes made before this release once. Test:
  `test/memory-forget.test.js`.
- **The night reads its notes again:** a note rewritten or pinned by hand while the night's model call is out is judged
  as it is now (its old words are never merged back; a pinned note is not retired), and the night keeps no diary
  written over a note deleted or rewritten meanwhile. Forget everything and the night take the agent's lock, so a
  merge made while Forget everything waits is deleted with the rest. A daily sweep (`memory.scrubForgotten`) clears the
  words of notes the previous release deleted while it ran beside this one, or after a rollback.

## Unreleased — Retry on a skill run checks the skill again (plan 127)

- **Skill runs retry only as offered:** a skill run's words hold the skill's instructions as they were, so Retry
  (`POST /api/v1/tasks/:id/retry`, the one the Dock calls through Network) now starts it again only while the catalogue
  still offers that skill to its owner, as a prompt skill, at the version the run was pinned to. A skill withdrawn,
  archived, gone stale, failed or flagged by a rescan, or changed since answers `409 actor.skill.not_runnable` with
  plain words, and no task is made. The Dock's item (`GET /api/v1/actions`), the conversation's Try again and the task
  page's Try again in Best mode make the same decision; a catalogue that cannot be read offers no Retry. Test:
  `test/skill-retry.test.js` (also owner-only retry, and Network's retry recorded as `via service:network`).
- **Checked where the task starts, too:** the same rule now runs where every task is made (`createTask`), right before
  it is written. A Try again form drawn while the skill was offered and sent after it was withdrawn, a fork from a
  saved step of a skill run, and the run's words sent again to `POST /api/v1/tasks`, `/chat` or `/tasks` now answer
  `409 actor.skill.not_runnable` (`503 actor.skill.unavailable` when the catalogue cannot be read) and start nothing.
  A copy made by Try again, which carries no skill mark, is known by the line its words start with, so its Retry and
  its Dock item are checked as well.
- **With the check-first retry (plan AW-06):** a stop after an action that may have happened still asks the person to
  say they checked it, and when the skill is no longer offered as it was there is no retry at all, checked or not: the
  task page shows why instead of the "I checked" form, the Dock keeps the check-first words and offers no Retry.
- **With desk pick-up (plan 129):** a stopped desk skill run whose skill is no longer offered as it was shows no "Pick
  up this desk run" card, since its Resume and Fork would start the old instructions; a pick-up form sent anyway is
  refused by `createTask` and starts nothing.

## Unreleased — raise a stopped daily limit for today (plan 250)

- **Limit Ask on /you:** when the personal Actor's own money or minutes limit for today keeps a due goal from starting,
  the first Ask on `/you` says which limit stopped it and offers one button to raise that limit for today (once more
  the saved amount, up to $1000 or 1440 minutes), or Not now. The saved limit never changes; a new UTC day or a change
  to the saved limits ends the raise. No Ask when the account allowance, a goal's budget or the schedule is what stops
  it, or when the limit is 0. `POST /api/v1/me/actor/limits/today`; migration `0096_actor_limit_today.sql` (expand).
  An answer names the UTC day of its Ask and the Actor it was shown for, and holds for that day and that Actor only; the raise is offered only when it alone would
  start a goal (not when the other limit, the day's task count or the operator's ceiling is used up), and it is kept
  only together with the run it starts. With the daily limits on /you (#899): no Ask while the day's assignments
  (`caps.runs`) are used; the Daily limits line and a refused "Do it now" read today's raised limit, the form the saved
  one. Test: `test/actor-day-limit-ask.test.js`.

## Unreleased — a yes in the conversation links the task it started (plan 17, AW-05)

- **Follow the task after a reopen:** the conversation's approval step (`GET /api/v1/runs/:id/steps?conversation=1`)
  now carries `result.started` once a yes started a coding task: its `id`, the conversation it is a turn of (`run`),
  where it stands (`status`, with `not_finished` for a hand-off Actor did not see end, and for a stop OpenVibe.Codes
  did not confirm, never `stopped`) and its chat (`url`). The
  answer reads, for example, "Approved · the coding task is under way". A task the person hid is named `gone` and not
  linked. The answer to `POST /api/v1/runs/:id/approvals/:approval` carries the same `started`.
- **One yes, one task:** the same answer again (a lost reply, a second tab) answers `200` with `repeat: true` and the
  same task, not `409`. A different answer is still `409`. Two yeses at once (the conversation and the approvals page)
  start one coding task: it takes the approval's own idempotency key. A no that lands while the yes is making the task
  wins: the yes is written in the task's own transaction and only over a pending request, so nothing starts and the
  yes answers `409` (before, it overwrote the no and the task ran). Test: `test/approval-started-link.test.js`.
- **A Feed task's yes:** main's Feed requests (#924) keep the approved task a Feed task and move the request onto it.
  That move is now made with the claim, so a no that lands meanwhile leaves the request on the task that asked and
  nothing starts. Test: `test/feed-requests.test.js`.

## Unreleased — a long run's first model stays on its receipt (plan 249)

- **Folded, not dropped:** a turn's receipt keeps at most 500 model calls. Past that the oldest call was dropped, so a
  long run lost the model it started on and its receipt undercounted tokens, dollars and seconds. Now the oldest call is
  folded into a running total for its rung, provider and model (`server/runtime/receipt-calls.js`), kept first in the
  order each was first folded; at most 50 totals name a model, and any further models fold into one total per rung.
  The turn's end now marks what it wrote by calls, not list length, so a late call past the cap is still written.
  Nothing is switched on. Test: `test/receipt-fold.test.js`.

## Unreleased — the Action Center list in order of what needs you (plan 61)

- **By stage, not by time:** `GET /api/v1/actions` now lists a person's items by stage: what waits on them first (an
  approval, a task that needs them), then what is running, then what failed or was interrupted, then the next
  scheduled runs (soonest first), then what is done. Inside a stage the newest comes first. Tasks are read open first,
  then failed, so a wait or a running task is never cut by the 50 behind newer finished work. A task asking its one
  question (stored as `needs_you`) and a running task whose newest line is "Needs you:" are read before every other
  task, so they are not cut behind newer running or done work either. Nothing to turn on. Test: `test/actions.test.js`.

## Unreleased — an error on /you stands by what failed (plan 55)

- **Errors in place:** on Actor home (`/you`) an error now shows next to the control that failed instead of in the one
  notice at the top of the page: a message that could not be sent in the docked composer's own note line (the words
  stay in the box), a failed Pause or rename under the status bar, a goal that could not be saved inside its sheet
  (scrolled into sight), and a failed button, switch or screen action under its row. One error at a time; the next
  action clears it, and the page's 15-second refresh leaves a section that shows one alone. The top notice keeps the
  short "done" lines. Browser test: `test/actor-you-errors-chrome.test.js` (390 and 1280, dark and light).

## Unreleased — room for the answer after the reasoning (plan 258)

- **No empty answers from reasoning:** a model call Actor makes straight to a provider whose reasoning spent its whole
  allowance (it stopped at the limit with no text and no tool call) may be made once more with 4096 tokens more for the
  answer. One owner per retry: a call OpenVibe.AI serves (a person's own key, the router, Exchange) is never made again
  by Actor, because AI's provider already does that, and the retry never falls to the person's own key. The retry is
  made only when the caller admits it: the agent loop counts the first call at once and admits the retry only when the
  task's budget has something left after it; a caller that admits nothing gets no retry. No retry when the whole room
  does not fit under the 16000 ceiling, or when the call stopped below the allowance it was sent (the model's own
  ceiling). The result carries both calls' cost and usage, and `answer_room` says what happened; a blank, refused or
  filtered retry gives no text. A retry that fails (a refusal, a timeout, a cancel) carries the first call's cost on
  its error, and the loop settles it, so no known cost is lost or counted twice. Never a third call.

## Unreleased — a notice wears the agent's face (plan §AB.31)

- **The agent on a notification:** every notice Actor sends to the Network (a step only the person can do, a task that
  finished or did not) now carries the agent it is about in `rich_content.agent`: `{ id, name, avatar_url?, hue?, glyph? }`.
  The agent is the one the task belongs to (`tasks.agent_id`, or the `agent:agt_…` it came through); a person's task
  with no agent of its own is their **Vibe**, the first agent every person has, with its face when it has one.
- Only what is safe to show travels: a name, a picture that is an https URL, a hue between 0 and 359 and a short glyph
  name. Anything else is left out, never guessed. Shared 4.251.0 draws the face; older clients show the message, which
  already reads right.

## Unreleased — the agent's files, mail and shared nodes (plan §Z.6, job 2)

- **Files (OpenVibe.Download):** `files_list` (a folder's files and folders), `files_read` (a text file of at most
  200 KB as text; a bigger or a binary file is described, with its link), and `files_save` (a file written under
  `Agent/…`, from text or from a file the task already made). The drive is reached through `openvibe-sdk/download`
  with the **person's own** token — never a sync key, never a service secret. A name that is taken gets the next
  free one ("notes.txt" → "notes (2).txt"), so nothing the agent did not make is ever overwritten.
- **Mail (OpenVibe.Mail):** `email_list` (the newest messages, at most 25, unread only if asked), `email_read` (one
  message as plain text only — never the HTML, never an attachment — framed as what it is: data from a stranger),
  and `email_draft` (a card with the draft and a link to the inbox). Mail's send is human-only, so the agent never
  sends: a draft is a draft, and the person sends it themselves.
- **Shared nodes (OpenVibe.Run):** `shared_node_check` runs a repository's own CI job on a shared node, as the job
  the checks scheduler makes (class `code`, artifact `openvibe-codes@1.0.0`, args of kind `check`), and answers the
  conclusion, the steps and the last forty lines of the log of the step that failed. Only a repository the person
  may read is run.
- Each of the three groups is a connector of the manifest (plan §Z.6), so the owner and the person switch them off
  and the daily cap counts their calls. The settings of a run (plan 11c) gate them too: a run with the files off
  never sees the file tools, and a run with the network off never sees any of the three.

## Unreleased — run settings and permission rules (plan 11c)

- **Two settings per run** beside its approval level: `files` (none, read, write; default write) and `network` (off,
  on; default on). Every tool module says what it `needs` (`{ files, network }`); a run whose settings do not give it
  leaves the tool out of the list and refuses it in one line. A task takes `settings: { files, network }`; the person's
  defaults fill the rest, and `tasks.run_settings` keeps what the run started with (migration 0074). The card's first
  steps say them ("Settings: reads your files · network on · asks before it acts").
- **Rules as data** (`server/runtime/run-policy.js`): an ordered list of `{ match: { tool, connector, risk, args },
  decision: allow | ask | deny, why }`; the last matching rule wins. The owner's list for everyone comes first and is
  final; then the person's. A deny is left out of the tools and refused with its why; an allow or an ask goes to the
  approval gate (`levels.decide({ rule })`): the floor first (money, a password, a deletion, a new recipient always
  ask), a site rule, the person's standing permission for that exact step, the person's rule, the level. An ask on a
  call the gate would not see goes through it, or is refused when nobody can be asked.
- **Unattended runs** (a schedule, a trigger Watch delivered, an agent's own routine, a run for nobody) never wait: the
  approval card stays for the person, and the step says the run goes on without it.
- **Starting points:** Careful, Balanced and Hands-off on the Settings page ("How your agent asks") write the rule list;
  files and the open web are set there too, and each rule can be removed. The owner's rules show read-only.
- **API:** `GET/PUT /api/v1/me/run-policy` (`{ files, network, rules }` or `{ preset }`), `GET/PUT
  /api/v1/admin/run-policy` (the owner's `{ rules }`).

## Unreleased — agents have souls

- **A soul** (`agents.soul@1`, Contracts 0.424.0; `openvibe-sdk/agents/soul` 0.165.0; migration 0072): who a personal
  agent is, kept apart from its instructions and its memory. `actor_agents.soul` is jsonb (null: no soul yet); a create
  and a patch take a `soul` that the SDK validates, and a catalogue answer carries it back with its `soul_md`.
- **The prompt:** a soul is the first block of a personal agent's prompt (`toPrompt(soul, { name })`) and the first
  prompt layer, before the person's instructions, so the cached prefix stays stable. It says who the agent is, never
  what it may do.
- **Import:** `POST /api/v1/agents/:id/soul/import` takes a `SOUL.md` of at most 20 KB and stores what
  `fromSoulMd` reads; an invalid result (a secret, a bad part) is 422.
- **Suggestions (Design rule 176):** `POST /api/v1/agents/:id/soul/suggest` waits in `actor_agent_proposals` as kind
  `soul` with `change()`'s words; the person accepts or dismisses it on the existing suggestions route. An agent never
  writes its own soul.
- **Your agents in the menu:** `GET /api/v1/me/agents/faces` answers each face's name, avatar, hue, glyph, state
  (working, asks, paused, resting), current step and number of asks, newest activity first and at most twelve; the
  same first-party CORS as the Actor strip, cached privately for 15 seconds.
- Pins: openvibe-contracts v0.424.0, openvibe-sdk v0.165.0.

## Unreleased — every AI call measured

- **AI meter** (`openvibe-sdk/ai-meter`, SDK 0.164.0): every model call Actor makes straight to a provider is recorded
  and sent to OpenVibe.AI's `POST /api/v1/usage/calls` (a call through OpenVibe.AI, with a person's own key or the
  router, is recorded by AI itself, so it is never counted twice): provider,
  model, task and call id, TTFT, tokens per second, latency, tokens, tool calls, the outcome, a failure's class, and
  the task's wall time on its last step. Actor's service token is narrowed to `ai.usage.report`. The meter is off in
  a drill and in tests, and it never fails or blocks a model call.
- Pins: openvibe-contracts v0.421.0, openvibe-sdk v0.164.0.

## Unreleased — make your own agent (blueprints)

- **Blueprints** (`agents.blueprint@1`, Contracts 0.419.0): a person's agent as one document of ten parts.
  - `POST /api/v1/blueprints` makes a draft, checked against the schema and `openvibe-sdk/agents/blueprint`'s rules;
    a blueprint carries no secret.
  - `PUT …/:id/draft` edits it, and `POST …/:id/publish` freezes it as version N. A published version never
    changes.
  - `GET /api/v1/blueprints` lists mine (`?scope=public` lists the gallery), and `GET …/:id?version=N` reads one
    version.
  - `POST …/:id/remix` makes a private copy that credits its source, only when the author named a licence.
- **Installs** (`agents.install@1`):
  - `GET …/:id/asks` is the install screen in words.
  - `POST …/:id/install` makes the person's own agent once every ask is agreed and the inputs are filled. Its
    instructions carry the inputs and the floor in words.
  - When a version is published, an install set to `same-or-less` takes it if it asks for no more. Any other install
    keeps it `pending`.
  - `POST /api/v1/agents/:id/install/update` takes the new version once its new asks are agreed.
- Migration 0071 adds the blueprint, version and install tables and lets an agent's instructions run to 20,000
  characters.
- Pins: openvibe-contracts v0.419.1, openvibe-sdk v0.162.0.

## Unreleased — Stop, not E-STOP

- The robot tools and page copy say Stop; `list_my_robots` no longer reads a latch field.

What changed in OpenVibe.Actor, newest first. Each site also publishes its patch notes at /updates.

## Unreleased — the same run shape as Codes and Run (`agents.run@1`, `agents.step@1`)

- **`GET /api/v1/runs`** lists the person's own runs newest first (`limit`, `before`, `status`, `agent`) in the one
  agent system's `agents.run@1` shape: owner, agent and product, parent run, budget, status, timestamps, result
  summary and cost. A task is the run; nothing new is stored.
- **`GET /api/v1/runs/:id/steps?after=`** reads the task's own event log as `agents.step@1`, one entry per output
  event, with the task event's seq as the cursor. `GET /api/v1/runs/:id` answers the same run shape when the reader
  asks for it with `Accept: application/vnd.openvibe.agents.run+json` (what `openvibe-sdk/agents` sends) or
  `?shape=agents.run@1`; the existing `agent.run@1` snapshot stays the default for its callers.
- Read-only and behind the existing `actor.task.read`/`actor.task.list`: only the person's own Network token or
  session, and another person's run is the same 404 as one that does not exist. Actor's tables are unchanged.
- The field map and what does not fit (per-step cost, Actor's `needs_you`, a tool call and its result as two log
  entries) are in OpenVibe.Contracts `docs/agents-runs.md`; the routes are in [docs/agent-runs.md](docs/agent-runs.md).
  Tests: `test/runs-api.test.js`.

## Unreleased — See it work (W1): the desk, the viewer and the replay

- **The desk tile** in a running task's card: the desk's private Live stream (started with the task's desk through Link's
  `desk.stream` and stopped with the task), with the still at 1/s when no stream is up. Under it the latest step in
  plain words, a ring where it last clicked, the browser page's address and where it is ("Your PC · its own desk",
  "OpenVibe computer"). The tile pauses its stream while off screen.
- **The viewer** (a tap on the tile): the desk fills a phone and sits beside the steps from 900 px, with Take over,
  Pause, Stop and Hand back. Take over takes a Run desk's live lease or makes Bot take the person's own input on a Link
  desk (their token, mapped to desk coordinates); the agent's input is refused while they drive. Hand back takes an
  optional note that reaches the run as the person's message. A `hand_to_person` step is an Ask that opens the viewer
  in control.
- **Replay**: every computer step keeps its still and its action. A finished task's card has a timeline to scrub, and
  each step opens the picture it saw. Typed text is redacted before it reaches the task's events, so neither the replay
  nor the task log carries it; a click keeps only its x,y.
- Migration 0070 (task stills); `GET /api/v1/tasks/:id/desks`, `/desk-still`, `/replay`, the desk take-over/hand-back
  and the person's input. Tests: `test/see-it-work.test.js`; screenshots: `test/see-it-work-shots.js`.

## Unreleased — the chat is the one place you use Actor (one agent system, stage 1)

- **Composer v2** (openvibe-shared 4.215.0, the `agent` preset): the chat mounts `OpenVibeComposer.mount` with Attach,
  Speak, the mode chip (Fast, Balanced, Best, Cheapest, Private) and the round send; files go through Actor's existing
  path (`POST /chat` with the file as data) and their chips show the read's progress. The dashed "Attach files" box and
  the separate model/mode controls are gone; the model lives at `/chat/model`.
- **Settings** (`/chat/settings`): the run defaults ("New runs: Only me … Apply to all my existing runs") moved off the
  chat. The route (`POST /chat/defaults`) and its behaviour are unchanged.
- **Four suggestion chips** on an empty chat, one line each, instead of the wall of starter cards; a chat with messages
  shows none.
- **The Console is folded in**: `/console` answers 301 to `/chat` (carrying `?ask=`/`?from=`), the bottom tab bar is
  Home, Chat, Agents, and the running tasks the Console listed are the chat's "Now" strip — one line each, Stop on each,
  hidden when nothing runs. `/me/spend` and the approvals, agents, computers and robots APIs and pages stay.
- **A running task is a card in the conversation** (title, state, the last steps, Stop), refreshed in place from
  `GET /chat/turn/:id`; stopping goes through `POST /chat/:id/cancel` and returns to the chat.
- Migration-free. Tests: `test/one-page.test.js`, plus the updated chat, console, model, sharing, allowance and
  self-host suites; screenshots at 390 and 1280: `test/one-page-shots.js`.

## Unreleased — skills that run code, sandboxed (HO8 step 3)

- **`actor.skill@2`: code in a sandbox** (plan HO8, ADR-060; contracts 0.343.0): a sandbox skill carries one to five
  tools and its code as ordinary `.js` text resources. The registry reads the code, never runs it, and fails a tool
  that reads `process.env`, starts a process, worker or `vm`, writes a file, builds code at run time, requires anything
  but Link's safe modules, carries an encoded blob or minified code, or reaches the network outside the `net` its tool
  declares; it flags any network use, timers over 5 s and loops over input. Every finding names its tool. The
  cross-field rules (a tool's entry is a resource, every code resource is a tool's entry, tool names are unique) are
  checked before anything is listed.
- **The bytes that run are the bytes that were scanned**: publishing a sandbox skill stores each code resource as a
  private OpenVibe.Media object under Actor's tenant and pins `{ name, media_id, sha256 }` on the
  `actor.skill-listing@2`; `server/skills/publish` is the registry's path (a prompt skill stays `actor.skill@1`).
- **`skill.run`**: a new HO1 kind ("running a skill's code in a sandbox"), allowable, with the exact target
  `<slug>@<version> <tool>` (plus ` · internet` when `net` is `public`), so "always allow" covers one version's tool.
- **The tool the agent calls**: each installed sandbox tool becomes a runtime function whose description is the tool's
  words plus its network in plain language and whose input is the tool's `args` schema; a bad input never becomes a
  job. A run is one OpenVibe.Run function job as the person (`X-OV-Subject` + `X-OV-Project`), artifact
  `openvibe-skill-runner@1.0.0`, the pinned inputs, the declared `net` and limits (never above the caps), `ttl_ms`
  120000, and the person's own machines before OpenVibe's pool. No node: a plain message and Link's "Run it on my
  machine" link, and nothing runs anywhere else. The tool's JSON comes back as untrusted data, cut to 64 KiB, with the
  job id, wall time and exit; Run's per-second metering is the cost.
- **The card and install page** say "Runs code in a sandbox on your machine or OpenVibe's", list each tool with its
  network in plain words ("no internet", "OpenVibe sites only", "the internet") and its limits, and show the scan's
  findings per tool. A flagged code skill installs only after the person reads them; a failed one never.
- Migration 0047 (`actor_skill_listings.code`, the document's own text, the `skill.run` kind). Tests:
  `test/skill-sandbox.test.js`.

## Unreleased — an agent's live canvas (HO9)

- **An agent's live panel beside the conversation** (plan track HO, wave 2; ADR-059, `actor.canvas@1`): the agent calls
  `canvas_set({ title, blocks })` and the panel is drawn beside its thread — a trip board, a price table, a checklist, a
  small chart — from data only (no HTML, no style, no script). The whole document is replaced and its version grows;
  it is validated against the released contract, and a picture outside openvibe.media, a markup block or another
  block the contract does not know is refused with the schema's plain reason and nothing is written. One run may call
  it at most 20 times. The panel lives in `actor_canvases`: one row per conversation (the thread's first turn), with
  the document, its version and the ticks waiting for the next turn (migration 0045).
- **The person's moves, never the canvas's**: a button's label is posted by the API as the person's own message — a
  normal turn from the newest turn of the conversation, at the agent's level and through its approvals, exactly as
  typing it would (nothing else happens). A checklist tick flips that item in the document (version + 1) and starts
  no turn; the next turn is told which item the person ticked, once, as its conversation context. Both go through the
  same-origin API (`GET /api/v1/me/canvases?thread=`, `GET /api/v1/me/canvases/:id`,
  `POST /api/v1/me/canvases/:id/events`) and another person's canvas is the same 404 as one that does not exist.
- **Where it shows**: the thread page draws it in the third column on a wide screen and as one closed "Canvas · N
  items" bar above the composer on a phone (open on tap; the open body scrolls inside at 45vh), with openvibe-shared
  v4.145.0's ov-canvas.js. The page redraws it from the thread's live events when `canvas_set` runs; a closed bar
  still updates its count and says "updated" for a few seconds. The document is in the account export and goes with
  the account. Test: `test/canvas.test.js`; openvibe-contracts v0.341.0 names the routes.
- **Chat can draw it beside a Vibe chat** (HO9 step 2): the two reads answer a cross-origin request from
  `https://openvibe.chat` only, with the person's own Network Bearer and no credentials mode (a cookie from another
  site is refused), and carry `Vary: Origin`; every canvas write stays same-origin. Test: `test/canvas.test.js`.

## Unreleased — the skills registry (plan HO2)

- **A skill is a document, and the registry vouches for it** (plan HO2, ADR-058; contracts 0.340.0): `actor.skill@1`
  is a slug, a name, a one-line description, a version, Markdown instructions, up to ten text resources and what it may
  ask an agent to do. It runs as a prompt and nothing else — no code, no binary, no install recipe — and it grants
  nothing: the agent's level and its approvals still decide every step. The document's integrity hash is not a
  signature (as for an agent's voice): the author in a document is a claim, and the listing is the only place a
  publisher is vouched for.
- **The scan comes first** (`server/skills/scan.js`): deterministic, no model, five rules over the words of the
  document — an act of a kind the skill did not declare, a request for a password, a key, a token or a seed phrase,
  files or notes sent to an address or a URL, a resource that reads as a script, a URL outside the hosts it declared.
  A block fails the skill (it never installs), a warning flags it (the person reads the findings and confirms), no
  finding passes it (it installs in one tap).
- **OpenVibe's own skills first** (`skills/`): four real documents — a stream recording's summary with its moments,
  the last seven days as a changelog draft, a price watch as a goal, a research brief with its sources — published as
  listings of publisher kind `openvibe`. Nobody may upload a skill in this wave.
- **Progressive disclosure**: an agent's prompt carries each installed skill's name and description only; the tool
  `load_skill(slug)` brings the instructions and the resources, framed as guidance from that skill. A skill changes no
  level and no approval.
- **The pages**: `/skills` (the catalogue, the scan's state in words) and `/skills/<slug>` (the instructions, what it
  may ask for in plain words, the findings, and the install). The agent's page lists its own skills, with Remove.
  `GET /api/v1/skills` and `GET /api/v1/skills/:id` answer the listing; `POST/DELETE /api/v1/me/agents/:id/skills`
  install and remove.
- **The curator ships with the catalogue**: a listing nobody has loaded for 30 days goes stale, for 90 days it is
  archived, and a stale or archived listing is not offered. The job asks at night what is due; it is off in a drill.
- Migration 0043 (`actor_skill_listings`, `actor_skill_installs`). Both tables go with the person: an account export
  carries the installs, and an account deletion erases them. Test: `test/skills.test.js`.

## Unreleased — memory that tidies itself (HO5)

- **An agent's memory that consolidates itself** (plan track HO, wave 2): once a person turns on "Tidy my agents' memory
  each night" on /memory, one due-based job runs each due agent's own notes through ONE model call a night, in the
  cheapest class that can wait (OpenVibe.AI's `batch`, or `background` when the client cannot ask for batch), and the
  answer is DATA: a list of merges, retires and promotions and a short diary, checked against the agent's own notes
  before anything happens. The sources of a merge are kept and marked `merged_into`, a stale note is marked
  `retired_at` and never deleted, a note that keeps coming up becomes a pinned note and the agent reads pinned notes
  first, and the diary is two to five plain sentences in the agent's voice (migration 0041).
- **The rules the model cannot break**: only the agent's own notes are touched — a note the person wrote, or pinned by
  hand, is left alone; every id in the answer must be one of the notes that were sent, so an id from another agent or
  another person is ignored; a merge longer than its sources together is refused; at most 20 changes a night, per
  person; and the person's own words still make the only active memory.
- **The person sees it and corrects it**: /memory and the agent's page show the latest diary entry and every change,
  each with Undo for thirty days (an undo brings the sources back and drops the merged note). A diary entry can be
  edited or deleted, and a note can be pinned by hand.
- **Consent and the job**: the setting is off by default and lives in a row per person with a `next_due_at` (never a
  weekly interval in the code); nothing runs for a person who has not turned it on, and the job is off in a drill and in
  a test. The diary and the history of the nights are in the account export and go with the account (ADR-033).
  Test: `test/memory-tidy.test.js`.
## Unreleased — triggers in conversation

- **The routine's card in the chat** (Opus): the turn that made a trigger shows it — when, in words (with its zone),
  what runs, the next run in the reader's own time, how the last run went (a link to it), which agent runs it, and On,
  Paused or Deleted. Its moves are plain forms that work with no script: Pause or Resume, Run now, and Undo for ten
  minutes, then Delete with a confirmation; a routine paused after failed runs says so and leads with Resume. Only the
  turn's requester, same-origin, and only a trigger that turn made (`POST /chat/:id/trigger/:tid`); Watch is called with
  the person's session. Schedules read the way a person says them: "Every hour at :30" (was "Every 30 minutes"),
  "Every 15 minutes", "Every 6 hours", "Every day at 08:00 and 20:00", "Every month on the 1st at 09:00", "Every year
  on 25 December at 09:00"; a rule with no plain phrase is "On a custom schedule, <cron>". Test: `test/trigger-card.test.js`.
- **Triggers made in the conversation** (plan §12 A-4): `schedule_trigger` turns "every weekday at 9, summarise my inbox"
  or "when a new issue lands in my repo, triage it" into a Watch subscription the person owns, created with their own
  token — never Actor's service token acting for them. The tool parses the sentence, and when it cannot (no time, no
  timezone, two times, no event it can name) it makes nothing and asks the one question instead. The card is a
  `trigger` step on the turn: when in words and cron, what it runs, the next run, the last result (ok, failed, needs
  you) and active/paused (migration 0037).
- **The person's moves** are Actor routes: `GET/POST /api/v1/triggers`, `PATCH /api/v1/triggers/:id`, `…/pause`,
  `…/resume`, `…/run` and `DELETE` (undo for ten minutes, then Delete with a confirmation). Another person gets 404.
  At most 20 active triggers, the smallest interval is 15 minutes, and five failed runs in a row pause the trigger and
  say so on the card.
- **Watch runs come back as assignment roots** with origin `routine` and the trigger's own level, capped there: a
  routine cannot borrow a higher standing level from its agent. Money, passwords, deletions and new recipients still
  always ask inside the run.
- Watch gets the routine's cron (`POST /api/v1/watches/:id/schedule`), a scheduled check that queues the action without
  fetching, and its own five-failed-check pause; an actor-agent delivery now names the watch and the Actor trigger.
- Contracts 0.330.0 adds `actor.trigger@1` and the `trigger` step on `actor.task-event@2`; Actor still pins 0.328.0
  until it is released, so the routes are guarded by `actor.task.read`/`actor.task.create` in the meantime.

## Unreleased — one Computer

- **One Computer** (plan 2026-11-07: "Surf, Computer and Actor are one experience"): when a task opens a desk, its
  own step carries `computer` (`session_id` — OpenVibe.Run's `ses_…`, or null on the person's own machine through
  Bot — `machine`, `where` and `cost_hint`) from the tool's answer, never the model's words. `GET /api/v1/tasks/:id`
  reads the same object off the task's own steps, with `driving` while the person holds the desk, and
  `agent.timeline-entry@1` stores it (migration 0035).
- **Take over / Give it back** are one API on the task: `POST /api/v1/tasks/:id/takeover` and `…/giveback`, built on
  the `hand_to_person` hand-off. While the person drives, `computer_input` and the acting `computer_browser` actions
  are refused with a clear reason; the task's timeline gets one `handoff` step and the Dock's timeline one step with
  the same Computer. Only the task's own person.
- **The still**: `GET /api/v1/tasks/:id/still` asks the session's own service (Run) for the newest frame as Actor's
  service token acting for the person, and answers the bytes with `Cache-Control: private, no-store`. A person's
  task only; another person, a signed-out visitor and an app token all get the same 404 as a missing task.

## 0.3.0 — 2026-11-07

- **Space's builder as a task of the person's one agent** (plan 2026-10-22 §Z, stage Z1): six new tools — `space_create`, `space_files_list`, `space_files_read`, `space_files_write`, `space_preview` and `space_publish`. The agent works on the person's own spaces through OpenVibe.Space's builder API (`/api/v1/builder/spaces`), as the person: another person's space is the same 404 as one that does not exist, and every write goes through the same path, limits and audit as Space's own editor.
- **Publishing waits for the person:** `space_publish` asks, and the answer lives in the Dock ("Needs you"); the tool says the space is not published yet until the person says yes.

## 0.2.0 — 2026-11-07

- **The one timeline behind the Dock** (design 2026-11-07): every mode of the agent (Chat, Codes, Run, Watch, Live, Surf) publishes the step it took as agent.step.started|updated|ended, and Actor keeps the one timeline: GET /api/v1/agent/timeline (cursor, mode and needs-you filters, the per-mode counts) and the live stream GET /api/v1/agent/timeline/stream. An entry is a title, an outcome and a link: the table has no column for a prompt or a diff, so none can be stored.
- **Needs you and the kill switch:** POST /api/v1/agent/approvals/:product/:id/decide answers an approval in the mode that owns it (the person's own token goes with it), and POST /api/v1/agent/kill-switch stops what is open and pauses the agent until the person resumes it.
- **Only me by default:** an entry is private until the person shares it through the one Share sheet; another person's entry is the same 404 as one that does not exist. The timeline is in the account export and goes with the person on deletion.

## 0.1.0 — 2026-10-08

- **First release:** the task router (plan T17, ADR-044). A task is classified, routed by `openvibe-sdk/placement`, run, checked by a second model family, and delivered as `platform.task@1` with its cost and explanation.
- **Agents:** the OpenVibe runtime (DeepSeek acting through OpenVibe.Search and OpenVibe.Tools), OpenAI's web agent, and an open model on OpenVibe's server for private mode. OpenVibe.Codes is listed for coding.
- **API:** tasks, a live stream, cancel, the agent catalog and a dry-run router. Capabilities: `actor.task.create`, `actor.task.read`, `actor.task.list`, `actor.agent.read` (openvibe-contracts 0.115.0).
- **Money:** a free tier per person and an operator daily ceiling. Budgets are hard.
