# OXAP Codex steering

A message sent with Steer while an OXAP Codex turn is running should reach that
same turn, right after the current tool call. Today HyperNeo holds it until the
whole run ends and then starts a second run with it.

## Facts this design rests on

- OXAP 0.2.1 (already the pinned release in `oxap/oxap-install.ts`) and Codex
  app-server 0.171.0-alpha.13.2 support explicit steer. A probe with the real
  Codex binary and a scripted model showed: a second `delivery: "auto"` submit
  during a run returns `run_active`; `delivery: "steer"` with `target_run_id`
  returns `admission: "steered"`; the run then emits
  `action.call.completed → run.steer.applied → run.completed` with one native
  `turn/start` and one `turn/steer`; stale or finished targets are refused with
  `invalid_steer_target`.
- OXAP decision 0013 makes a steer settle before its run's terminal: either
  `run.steer.applied` or `run.steer.dropped` (reason `run_terminated`), both
  carrying the submit `request_id`. A steer must not carry `model_id` or other
  run controls.
- In HyperNeo, Steer and Enter send `deliveryMode: 'immediate'`; Queue sends
  `'defer'`. `decideDeferAdmission` keeps deferred input out of the session
  queue while the session is busy, so anything the prompt feed yields during a
  run is immediate input. The Claude path already injects it into the running
  turn.
- The OXAP path cannot: `OxapQuery[Symbol.asyncIterator]` in
  `oxap/oxap-query.ts` reads one prompt, then drains that run's events to its
  terminal before reading the next. `createOxapQueryHub().submit` in
  `oxap/oxap-query-hub.ts` always sends `delivery: 'auto'` and refuses while a
  stream is active.

## Result

With the real Codex app-server behind OXAP 0.2.1, a Steer message sent while a
tool call is running produces:

1. exactly one native `turn/start` and one `turn/steer` for the two messages;
2. `run.steer.applied` for that message's request id, before `run.completed`,
   on the same `run_id`;
3. one assistant turn in the chat whose final reply follows the steer;
4. the steered message's delivery row reaching consumed, and no second run.

A Queue message sent during a run still starts its own run after the terminal.
A steer that OXAP drops at the terminal starts the next run once, without a
second `onSubmitted` write.

## Design

Two pure decisions, effects at the edges.

- `routePrompt({ activeRunId, steers })` returns `steer` when a run is active
  and the adapter advertises `session.message.delivery.steer`, else `submit`.
- `settleSteer(event, pending)` maps a `run.steer.applied` or
  `run.steer.dropped` event to `{ applied | dropped, message }` by `request_id`,
  or to nothing.

The hub gains a separate steer request; the query gains a concurrent prompt
read. Nothing else changes: no new queue, no new table, no UI flag.

## Steps

Each step is one PR, merged in this order.

### 1. Hub: targeted steer request

`packages/daemon/src/lib/oxap/oxap-query-hub.ts`

- Add `steer(sessionId, runId, message)` to `OxapQueryHub`
  (`oxap/oxap-query.ts` type) and implement it in `createOxapQueryHub` as an
  `oap.query.steer` pipeline: `messageContent` (reused) → pure
  `steerParameters` building `session.message.submit.request` with
  `delivery: 'steer'`, `target_run_id` and `messages` only → `client.request`
  → pure `steerAdmission` that requires `admission: 'steered'` and
  `run_id === runId`, returning `{ requestId }`. It requires the active stream
  for that session and run, and never touches `starting` or opens a stream.
- Read `session.message.delivery.steer` from the capabilities response the hub
  already requests (fetch it for every adapter once, not only when model
  selection is unknown) and expose `steers(): boolean`.
- Not called yet.

Tests (`tests/unit/lib/oxap/oxap-query-hub.test.ts`): the steer envelope
carries no `model_id` or choices; a non-`steered` admission or a different
`run_id` throws; `invalid_steer_target` surfaces as an `OxapHubRequestError`
with that code; `steers()` follows the advertised level.

Estimate: 2 files, ~45 lines, ~90 test lines.

### 2. Query: steer active-run input and settle it

`packages/daemon/src/lib/oxap/oxap-query.ts`,
`packages/daemon/src/lib/agent/query-runner.ts`,
`.claude/skills/verify/` (new journey and probe)

- Keep one pending `prompt.next()` across the loop. While draining events, race
  it with the next event. When a prompt arrives, `routePrompt` decides:
  - `steer`: call `onSubmitted`, then `hub.steer`, and record
    `{ requestId, message }` as pending.
  - `submit`: keep it as the next run's message (today's behaviour for
    adapters without steer).
- On each event, `settleSteer` resolves pending steers: `applied` calls
  `onAccepted(message, runId)`; `dropped` carries the message to the next run.
- A steer refused with `invalid_steer_target` (the run ended between read and
  request) is also carried to the next run.
- A carried message is submitted first on the next loop pass and skips
  `onSubmitted`, because its delivery row is already marked submitted; its
  admission calls `onAccepted` as usual. This is the only path that keeps
  input from being lost or written twice.
- `query-runner.ts` keeps its existing `onSubmitted`/`onAccepted`/`onRefused`
  callbacks. The change there is limited to what the concurrent read needs, if
  anything; measure before the PR.
- Add the verify journey `oxap-codex-steer.md` and its probe (below) in this
  PR, since this is the step users can observe.

Tests (`tests/unit/lib/oxap/oxap-query.test.ts`, fake hub): an immediate
prompt during a run calls `hub.steer` once and `hub.submit` once in total; the
prompt is acknowledged only on `run.steer.applied`; `run.steer.dropped` and
`invalid_steer_target` each lead to exactly one later `submit` with one
`onSubmitted` call; a prompt read after the terminal starts a new run; an
adapter without steer keeps the old order.

Estimate: 2–3 files, ~110 lines, ~180 test lines. If the measured change
exceeds the budget, split the carried-message path into its own PR first.

### 3. Composer: show Steer for OXAP Codex

Only needed if the PR that hides Steer for OXAP Codex (#11712) has merged by
then. Remove that hide in `packages/web/src/components/MessageInput.tsx` and
`InputTextarea.tsx`, keep its `/compact` refusal, and update its journey. If
that PR is still open, narrow it to the compaction wording instead.

Tests: component test that an OXAP Codex chat with a running turn shows the
Steer button and sends `immediate`.

Estimate: 2 files, ~15 lines, ~40 test lines.

## Verification with real Codex

New journey `.claude/skills/verify/journeys/oxap-codex-steer.md`, using the
shared isolation in `SKILL.md`, the pinned OXAP binary and the real Codex
app-server binary with a scripted loopback model (no credentials):

1. Start an isolated daemon with an OXAP Codex chat.
2. Send a prompt; the scripted model calls `sleep 5; echo MARKER`.
3. While the tool runs, send a second message through the daemon RPC with
   `deliveryMode: 'immediate'`.
4. Assert the four Result items from the hub wire log, the hub event stream
   and the daemon DB, printing counts and exit codes.
5. Repeat with the model held past the steer until the run ends without
   applying it; assert `run.steer.dropped`, then exactly one new run carrying
   the message.

An explicitly authorized live run repeats step 1–4 with a signed-in Codex
wrapper, as `oxap-codex-chat-continuity.md` does.

## If a step needs an OXAP change

If the Codex adapter does not advertise steer, does not emit
`run.steer.dropped` before the terminal, or omits `request_id` from either
settlement, stop that HyperNeo step. File the gap in the OXAP repository, land
the fix and a release there, then bump `OXAP_VERSION` in
`packages/daemon/src/lib/oxap/oxap-install.ts` in its own PR before resuming.
HyperNeo adds no workaround for a missing settlement.
