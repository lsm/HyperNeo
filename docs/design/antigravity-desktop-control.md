# Antigravity Desktop control

Research: November 2026, Antigravity 2.35.2 on macOS. Proposal only.
Merge contract: this page and its evidence file, zero production/test lines.

Send shipped in #11935. The remaining work is three slices (send admission and
correlation, stop, history), each a separate issue and PR of about 300
production lines with tests, each proven with the verify skill.

## Decision

Extend the existing `antigravity-desktop` work adapter
(`packages/daemon/src/lib/drivers/antigravity-desktop-discovery.ts`) with send,
stop and turn history. Talk to the language server the running app already
starts, over its local Connect JSON API, the way Copilot Desktop control talks
to the app's advertised WebSocket (`copilot-desktop-channel.ts`,
`copilot-desktop-control.ts`, `copilot-desktop-adapter.ts`). Do not drive the
GUI, and do not start a second language server: the conversation, its model
settings and its live turn state belong to the app. Keep `antigravity-cli` (ACP
over `agy`) unchanged; it owns CLI conversations and already skips Desktop ids.

## How the app is reached

- The app starts its bundled `language_server` with `--https_server_port 0` and
  passes its host bridge token on stdin, so the command line has no secret.
- It advertises itself in `~/.gemini/antigravity/daemon/hub_<httpPort>.json`
  (mode `0600`, owner only): `pid`, `httpsPort`, `httpPort`, `lsVersion`,
  `csrfToken`.
- `httpPort` serves `POST /exa.language_server_pb.LanguageServerService/<Method>`
  with `content-type: application/json`, `connect-protocol-version: 1` and header
  `x-codeium-csrf-token`. A missing token returns `401 missing CSRF token`, a
  wrong one `401 invalid CSRF token`.

The channel (`antigravity-desktop-channel.ts`, shipped) reads every
`hub_<port>.json` with the private-file checks Copilot uses (regular file, owned
by us, no group or other bits, `O_NOFOLLOW`, size cap). It keeps a file only
when its `httpPort` matches the file name and `lsof` shows its `pid` as the sole
owner of the `127.0.0.1:httpPort` listener. Control needs exactly one such live
advertisement. A crashed app leaves its file behind; that file fails the
listener check and is ignored, so one live app beside stale files is usable,
while two live apps mean "unavailable". The check repeats before every call.
Control is advertised only while it passes; otherwise the adapter stays find
only. The token is held in memory for one call and never logged, stored or
returned.

## App behaviour the contract relies on

Each line is backed by the evidence file below.

- `GetAllCascadeTrajectories` returns, per conversation, `status`
  (`CASCADE_RUN_STATUS_IDLE` or `CASCADE_RUN_STATUS_RUNNING`), `stepCount` and
  `lastUserInputStepIndex`. The status turns `RUNNING` as soon as a send is
  accepted, before its step is visible, and back to `IDLE` when the turn ends or
  is cancelled.
- `SendUserCascadeMessage` takes `{cascadeId, items:[{text}], clientMessageId}`
  and answers `200 {}`. The resulting `USER_INPUT` step echoes the id in
  `userInput.clientMessageId`.
- A send into a `RUNNING` conversation also answers `200 {}` but adds no step.
  When the server later retried a failed turn, a message sent during that turn
  ran after the retry. When the running turn was cancelled instead, the message
  was dropped. So `200 {}` means "accepted", never "delivered".
- During a server retry the last step is an `ERROR_MESSAGE` while the turn is
  not over, and a message sent then is held back.
- `CancelCascadeInvocation {cascadeId}` answers `200 {}` in any state. On a
  running turn, the `PLANNER_RESPONSE` becomes `CANCELED` and the status
  becomes `IDLE`. On an idle one it changes nothing.
- A held-back message keeps its earlier `createdAt`, so steps are ordered by
  index, never by time.

## Operations

| Work capability | RPC | Request |
| --- | --- | --- |
| `send` | `SendUserCascadeMessage` | `{cascadeId, items:[{text}], clientMessageId}` |
| `stop` | `CancelCascadeInvocation` | `{cascadeId}` |
| `status`, `turns`, `readTurns` | `GetCascadeTrajectorySteps` | `{cascadeId, stepOffset}` |
| run state for all of them | `GetAllCascadeTrajectories` | `{}` |

Target admission (shipped): the id must match `^[\w-]{1,128}$` and resolve
through the existing catalog read (desktop rows only, top level, `source = ''`),
so control can only reach a conversation discovery already shows. Unknown ids
return `not_found` with `notSent`.

### Send

Shipped in #11935: send refuses `busy` when the last step is `GENERATING` or
`RUNNING`. It then sends with a fresh `clientMessageId` and returns the receipt
`{executionId: cascadeId, inputId: clientMessageId}`. Within five seconds it
reports `delivered: true` if a new `USER_INPUT` with the same text appears, and
otherwise `delivered: false, unconfirmed: true`. Two gaps remain, and the
admission and correlation slice closes both:

1. **Admission.** Busy is decided by the conversation `status`, not the last
   step. Send is admitted only when the status is `IDLE` and the last step is
   not a trailing `ERROR_MESSAGE` (a retry may still come). Anything else is
   `busy` with `notSent`; the hint tells the caller to wait, or to stop the turn
   first. This covers retries and concurrent sends from the app or another
   caller: none of them is ever queued behind a running turn, so queue and
   steer stay out of scope without hidden queueing.
2. **Correlation.** `delivered: true` requires a step whose
   `userInput.clientMessageId` equals the receipt's `inputId`. Text and step
   counts are not evidence.

Outcomes:

| Where it stops | Result | Safe to resend? |
| --- | --- | --- |
| Before the request leaves (`not_found`, no live app, `busy`, connection refused) | rejection with `notSent: true` | yes |
| The app answers `4xx` | rejection, no `notSent` | after `status` |
| The request left but the reply is lost, times out, is `5xx` or malformed | `delivered: false, unconfirmed: true` with the receipt | after `status` |
| `200 {}` but no step with the id yet | `delivered: false, unconfirmed: true` with the receipt | after `status` |
| A step carries the id | `delivered: true`, `confirmedAt` | n/a |

Any outcome without `notSent` must be reconciled before a retry. `status` with
the receipt reports it `observed` once a step carries the id. While no step
does and the conversation is `RUNNING`, it reports `pending`, and a resend is
`busy` anyway. Once the conversation is `IDLE` with no such step, it reports
`unavailable`: the app dropped the message, and a resend cannot duplicate it.

### Stop

`stop` is admitted when the status is `RUNNING` or the last step is a trailing
`ERROR_MESSAGE`. Otherwise it returns `stopped: false` and sends nothing.
After `CancelCascadeInvocation` it waits up to five seconds:

- `stopped: true` once the status is `IDLE` and the step that was running
  reads `CANCELED`, or the trailing error has no retry after it.
- `stopped: false` if the turn finished on its own first (`IDLE`, not
  `CANCELED`).
- `unreachable` without `notSent` if the status is still `RUNNING`: the cancel
  may have landed, so the caller reads `status` before stopping again.

A cancel drops any message the app accepted while that turn ran. Admission
already refuses such sends, so only a send from outside HyperNeo can be lost
this way.

### History

`status`, `turns` and `readTurns` map steps to turns in step order. Each
`USER_INPUT` opens a turn, and the next `PLANNER_RESPONSE` closes it. An
`ERROR_MESSAGE` marks the turn failed but does not close it, because the server
may retry it. Tool steps stay inside the turn as counts only. Paging uses
`stepOffset`. The live state comes from the conversation `status`. Discovery
keeps its `done` status and watch hint; live state is only on `status`.

## Slices

1. **Send admission and correlation.** Add the run-state read to the control
   module; admit send on `IDLE` with no trailing error; confirm by
   `clientMessageId`; return `unconfirmed` with the receipt for every failure
   after dispatch.
2. **Stop.** `stop` in the control module, using the same run-state read, and
   the `stop` capability.
3. **History.** `status` (including receipt observation), `turns` and
   `readTurns` in `antigravity-desktop-history.ts`.

Each slice:

- Adds unit tests against a fake local Connect server: no app needed. The tests
  include token, owner and stale-advertisement rejections.
- Adds an isolated-daemon verify journey against a fake app, plus an attended
  live check that drives a disposable Desktop conversation through the adapter.

Out of scope:

- Start, rename, archive, steer, queue and compact.
- Windows and Linux paths.
- HTTPS (`httpsPort`).

## Evidence

[probe.txt](../../.claude/skills/verify/evidence/antigravity-desktop-control/probe.txt)
holds the probe output. Two disposable conversations were created for it, then
sent to, read and stopped through the API above. Conversation ids, ports,
timestamps, the token and account fields are not recorded.

## Risks

- **The API is internal and unversioned.** `lsVersion` is in the advertisement,
  so slices validate every response with zod and turn a shape mismatch into
  `unreachable`, never a crash.
- **The run state could lag the step list.** Admission reads both, and the send
  and stop journeys check them against the live app.
- **The catalog may not be visible while the app writes it.** A bare
  `bun:sqlite` read-only open fails while the app is running and its WAL is
  non-empty. The repo's `readAntigravityDesktop` still lists the probe
  conversations in that state, so target admission relies on it. Each journey
  re-checks this with the app running.
