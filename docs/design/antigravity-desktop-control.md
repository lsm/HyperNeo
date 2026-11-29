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
  had still not appeared 20 s later, and then appeared just before the next
  accepted send. So `200 {}` means "accepted", never "delivered", and an
  accepted message can surface much later.
- After a server-side failure the last step is an `ERROR_MESSAGE`, and the
  server may retry the turn later; a message sent before the retry was held
  back. The run status during a retry was not captured, so this design treats
  it as unknown.
- No barrier was found that proves an accepted message will never appear:
  a dropped message and a late one look the same.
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
   not a trailing `ERROR_MESSAGE`, whatever the status, because a retry may
   still come and its run status is unknown. Anything else is `busy` with
   `notSent`; the hint says to wait or to continue in the app.
2. **Serialization.** The control module holds one in-process lock per
   conversation id across the admission read, the send and the confirmation
   wait (and across stop), so HyperNeo calls to one conversation never
   overlap.
3. **Outstanding sends.** When a send ends `unconfirmed`, the control module
   keeps its receipt in memory for that conversation. While one is kept, a new
   send is `busy` with `notSent` ("an earlier message may still arrive"),
   even if the app reads `IDLE`. The receipt is released once a step carries
   its id, and otherwise after 10 minutes. The guarantee is limited to one
   daemon process: after a restart, after those 10 minutes, or from a second
   HyperNeo daemon on the same machine, a new send can race an earlier
   uncertain one, which then stays `unconfirmed`.
4. **Correlation.** `delivered: true` requires a step whose
   `userInput.clientMessageId` equals the receipt's `inputId`. Text and step
   counts are not evidence.

The app's own user is outside that lock. If they start a turn between the
admission read and the send, the app may hold the message, run it, or drop it,
exactly as for any send into a running turn. Such a send is `delivered` only
if its id is observed within the wait, and stays `unconfirmed` until it is;
nothing guarantees which.

Outcomes:

| Where it stops | Result | Safe to resend? |
| --- | --- | --- |
| Before the request leaves (`not_found`, `busy`, no live app, connection refused) | rejection with `notSent: true` | yes |
| The app answers `401` (the CSRF check, before any handler) | rejection with `notSent: true` | yes |
| Anything else after the request left: another `4xx`, `5xx`, a lost or timed-out reply, a malformed reply, or `200 {}` with no step carrying the id yet | `delivered: false, unconfirmed: true` with the receipt | no |
| A step carries the id | `delivered: true`, `confirmedAt` | n/a |

Every outcome without `notSent` returns the receipt, so the caller always holds
it. `unconfirmed` means "may still arrive": HyperNeo never resends it on its
own, and the hint tells the caller to check the conversation in the app before
sending again. Each slice is safe without the next one, because no slice ever
reports an uncertain send as safe to repeat. The history slice only adds a
positive answer: `status` with the receipt reports `observed` once a step
carries the id, and `pending` otherwise. It never reports a non-delivery,
because no barrier proves one.

### Stop

Stop cancels only an invocation it can name: the status is `RUNNING` and the
last step is a `PLANNER_RESPONSE` reading `GENERATING`. That step's index names
the turn. Every other state returns `unreachable` with `notSent` and cancels
nothing, with a hint to stop the turn in the app. That includes `IDLE` (a retry
may be pending), the gap before a new input is visible, and a `USER_INPUT`,
tool or `ERROR_MESSAGE` step.

After `CancelCascadeInvocation` it waits up to five seconds for `IDLE`, under
the same per-conversation lock, then reads the steps once. Exactly one row
applies:

| After the wait | Result |
| --- | --- |
| `IDLE`, the named step reads `CANCELED`, no step after it | `stopped: true` |
| `IDLE`, the named step reads `DONE`, no step after it | `stopped: false` |
| Anything else: still `RUNNING`, any step after the named one, or the named step in another state | `unreachable` without `notSent` |

`CancelCascadeInvocation` is not scoped to a turn. If the named turn ends and
the app's own user starts another before the cancel arrives, the cancel can
stop that new turn. The lock cannot prevent it, so the contract reports it:
a step after the named one exists, so stop returns `unreachable` with a detail
saying a newer turn may have been stopped, and never `stopped: true`.

A cancel may drop a message the app accepted while that turn ran. Admission
refuses such sends from HyperNeo; a send that raced the app's own user stays
`unconfirmed` until its id appears, as above.

### History

`status`, `turns` and `readTurns` map steps to turns in step order. Each
`USER_INPUT` opens a turn, and the next `PLANNER_RESPONSE` closes it. An
`ERROR_MESSAGE` marks the turn failed but does not close it, because the server
may retry it. Tool steps stay inside the turn as counts only. Paging uses
`stepOffset`. The live state comes from the conversation `status`. Discovery
keeps its `done` status and watch hint; live state is only on `status`.

## Slices

1. **Send admission and correlation.** Add the run-state read and the
   per-conversation lock to the control module; admit send on `IDLE` with no
   trailing error; confirm by `clientMessageId`; return `unconfirmed` with the
   receipt for every outcome after dispatch except `401`.
2. **Stop.** `stop` in the control module, using the same run-state read, and
   the `stop` capability.
3. **History.** `status` (including receipt observation), `turns` and
   `readTurns` in `antigravity-desktop-history.ts`.
4. **Start, rename and archive.** `start` reads the app's default model
   (`GetCascadeModelConfigData`), calls `StartCascade` with the interactive
   source, sets the title, sends the first message with that model in
   `cascadeConfig`, and waits until the conversation list shows it. `rename` and
   `archive` set the `title` and `archived` annotations
   (`UpdateConversationAnnotations`) and reread them to confirm. While the app
   runs, `find` and `status` mark archived conversations, and `send` refuses
   them. With the app closed, find cannot see the archived flag.

Each slice:

- Adds unit tests against a fake local Connect server: no app needed. The tests
  include token, owner and stale-advertisement rejections.
- Adds an isolated-daemon verify journey against a fake app, plus an attended
  live check that drives a disposable Desktop conversation through the adapter.

Out of scope:

- Unarchive, steer, queue and compact.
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
- **The run status during a server retry is unknown.** Send treats a trailing
  error as busy, and stop refuses it without cancelling. If a live check catches a retry, the
  slice records its run status in the evidence before relaxing either rule.
- **The run state could lag the step list.** Admission reads both, and the send
  and stop journeys check them against the live app.
- **The catalog may not be visible while the app writes it.** A bare
  `bun:sqlite` read-only open fails while the app is running and its WAL is
  non-empty. The repo's `readAntigravityDesktop` still lists the probe
  conversations in that state, so target admission relies on it. Each journey
  re-checks this with the app running.
