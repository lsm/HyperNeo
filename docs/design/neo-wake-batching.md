# Neo wake batching and context compaction

Status: proposal, 2026-12-11. Design only. Paths without a prefix are under
`packages/daemon/src/lib/`.

## Why

A worker update can start a turn that reads a long conversation. Count the input,
the turn and each model call separately. Several updates can share a turn, and a turn
can issue tools before its final call returns "No response requested." That reply
alone tells us neither how many turns did nothing nor what batching would save.

To estimate avoidable work, start with inputs followed by a single silent call and
no tools. Attribution by the most recent input is approximate. Measure actual savings
across complete turns, including delayed work, cache misses and summary costs.

In `neo/attention/round-plan.ts`, `mayStart` lets a P2 or P3 line start a round
when Neo's turn has just settled or Neo is idle. So every turn end
pulls in whatever progress has arrived since, and that delivery is itself a turn whose end
pulls in the next. Progress reports keep Neo turning even when none of them needs it.

The same size problem shows up inside each turn. Conversations grow until the model's own
limit compacts them mid-turn, on a cold or half-warm cache, while short idle gaps compact
nothing at all.

## 1. Wake at once only for decisions

The levels in `neo/attention/decide.ts` and the packs already separate "decide now" (P1)
from progress (P2) and stuck state (P3). Apply these rules at insertion and round planning:

1. **Progress waits for its own 10 minutes.** A round with no eligible P1 line sends only
   when its oldest pending P2 or due P3 line has waited at least 10 minutes (from when it
   was held or became due). That clock belongs to the line, so other rounds, P1 included,
   do not reset it. The `settled`, idle and 30-minute busy-grace arms of `mayStart` go
   away. Gate both root delivery and helper handoffs on the same decision. Five minutes
   of waiting or more than five chores may influence routing within an eligible batch,
   but neither can start a helper early, even in a helper-only round.

   On every newly held P2 or P3, `neoAttentionDelivery` in `neo/attention/tell.ts`
   requests planning immediately, including for non-chore events. Planning arms one
   timer for the earliest pending deadline, measured from insertion for held lines
   and from the due time for scanned lines. Later arrivals cannot postpone it.
   At expiry run a full round. The five-minute sweep restores timers after restart.

   A newer report replaces the older one but keeps its clock. For a `latestOnly` kind
   such as `turn.report`, `holdOnce` (`packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts`)
   deletes the pending report it supersedes. The new row then carries the oldest
   superseded row's held time, and planning reads that instead of the job's `createdAt`.
   Reports every nine minutes still reach Neo 10 minutes after the first.

2. **A new stuck step is a decision.** The first tell of a `todo.blocked` or `todo.stalled`
   episode (told 0 times before) sends at once, as P1 does, whether a worker reported it or
   the round found it. Its later rungs keep their ladder (`todo.blocked` 4 h and 24 h,
   `todo.stalled` 4 h) and the 10-minute rule. An open card on the subject still covers
   it, as today.
3. **PR merges are decisions.** `coding.merge_confirmed` moves from P2 to P1
   (`neo/packs/coding/attention.ts`): a merge usually unblocks the next step.

When urgent and overdue lines compete for a round, `renderNeoRound` reserves room
for both. Count headings, subject labels and the overflow notice within the 4,096-byte
UTF-8 budget. Reserve a short preview of the oldest overdue progress line, then give
urgent lines the remaining space, oldest first. Clip previews on character boundaries
so the first urgent line and the reserved overdue line both appear, even when either
could fill the round alone. Show urgent lines first. Use spare room for other overdue
lines oldest first, then other pending lines. Queue another round immediately for
lines left out.

Every kind that is P1 today keeps waking Neo at once, for example worker questions, blocked
and failed reports (`worker.report`), failed or needs-you turn reports, session errors, held
and failing merges, `plan.check_terminal`, `coding.github_budget` and scheduled wakes Neo set
for itself. Rules 2 and 3 add new stuck steps and confirmed merges. Human messages and card
answers never enter the round. Everything else, such as `worker.report` with kind `done`,
other `turn.report` lines and PR notices, waits.

The cost is that a finished todo reaches Neo up to 10 minutes later. Planned next steps do
not wait for it: the daemon starts a step once the steps it depends on are done
(`neo/todo-dependencies.ts`). Only a next step Neo has not planned yet waits.

Codex threads take the same path. A Codex worker reports with the same `message.send` as any
other worker (`neo.workerQuestionReport` in `neo/service.ts`), and the round reads Neo's
idle state from `session.updated`, which every driver publishes. Nothing is driver-specific.

## 2. Compact when the cache is warm

Resolve two independent token counts in core for Neo and for workers inside a todo.
Start both roles at `turnEndTokens = 150000`, with `hardLimitTokens = 250000` for Neo and
`300000` for todo workers. Pass the
resolved policy to both decisions. Changing either value must leave the other alone.
Validate positive integers with the soft threshold below the hard limit. Recompute
the effective limits on model changes and fallback. Respect a smaller native limit
and cap the soft threshold at 90% of the point where the SDK compacts by itself (the
window minus its reserve). A 128k model then compacts at turn end above 85.5k and a
200k Kimi model above 139.5k. Other 200k and larger models keep 150k.

- **Soft threshold.** Crossing it during work does nothing. If the turn continues
  from 150k to 190k, compact once at the natural turn end if the session is idle
  and current context exceeds the soft threshold. Exactly 150k does not qualify.
  Use current context after the latest compaction. For Codex, add an optional
  `usage.context.last` to `WorkTurnFact` from the final distinct response's input
  tokens. Invalidate it on a later compaction until a new measurement arrives.
  A 310k peak followed by compaction and a 60k final context needs no further
  summary. Skip missing, stale or incomplete readings, interrupted turns and
  compaction turns. Never substitute the peak or sum the calls.
- **Hard limit.** Only this value controls forced mid-turn compaction. Translate it
  to the supported Claude window or percentage in `agent/query-options-builder.ts`
  and to Codex's `model_auto_compact_token_limit` when starting a thread. Apply the
  limit once. An existing percentage must not independently cap a 1M window at
  100k or scale an already reduced window again. Ordinary chats keep their
  `autoCompactPercent` behavior.

The first release supplies defaults through a pure policy resolver, with no settings
UI or automatic tuning. Later, resolve each field separately from a user's explicit
choice, then a recommendation for that user's role and model, then its default.
Never tune a pinned value. Reject invalid manual pairs. Discard recommendations
that conflict with a pin. With sparse data, keep defaults for unpinned values.
Evaluate recommendations on recent completed turns using
cache reads and writes, summary and re-read cost, delay to human input and forced
compactions. Compare against the current policy before applying a change.

Human input comes first. A compaction is a turn on the session, so input that arrives
during it would queue behind it. When the waiting input is human, the daemon stops the
compaction (the adapter's `stop`, as the stop button does) and delivers the input once the
stop is confirmed. On Codex the stop must also end the adapter's own wait. Today `deliver`
in `drivers/codex-desktop-adapter.ts` awaits the compaction, the Desktop reader keeps
polling after an aborted turn, and the app-server listener (`drivers/codex-app-server.ts`)
ignores a turn that ends before a compaction event. An aborted compaction turn instead ends
that wait at once as not compacted, so the input is delivered exactly once, without waiting
for the timeout. Input from Neo or the daemon waits, at most the existing 180-second
compaction timeout (`WORKER_COMPACTION_TIMEOUT_MS`).

A stop, failure or timeout does not prove the context is unchanged: the provider may
already have saved a summary whose completion was lost, or may finish after the timeout.
So before sending queued input the adapter reads the thread's real state: on Codex, the
rollout's latest `compacted` entry and active turn (`completedDesktopCompaction`,
`readActiveCodexTurn`); on Claude, the session's latest compact boundary. A saved summary
counts as this compaction even without its completion. A compaction turn still running is
waited for, or stopped when the input is human. A completion that arrives after the
timeout is recorded against that compaction and starts nothing: no second summary and no
stop of the next turn. Either way the next natural turn end decides again, and there is no
other retry.

Between todos the existing rule stays: a reused worker is compacted before a new todo
(`compactBeforeReuse`), whatever its size, because a new todo is a new job
(`worker-token-cost.md`). Sessions whose adapter has no `compact` (Claude Desktop) are
skipped; their own limit applies.

Illustrative replay of 30 days of Claude calls (optimistic: summary 15k, re-read 20k; conservative:
25k and 40k):

| Rule                         | Workers             | Neo                  |
| ---------------------------- | ------------------- | -------------------- |
| Turn end above 150k (chosen) | saves 7.1% to 16.5% | saves 31.8% to 43.1% |
| Turn end above 100k          | -2.6% to 17.2%      | 17.4% to 44.4%       |
| Hard mid-turn limit at 150k  | -37.8% to 5.8%      | -16.1% to 30.8%      |

The replay approximates a turn end by a call without tools. It does not establish
an optimum or predict Codex savings. Of these options, only 150k at turn end saves
in both scenarios for both groups. A forced mid-turn summary can cost more than it saves.

## 3. No fresh session after an hour idle

**Scope change from #13245, for the human to accept at sign-off.** The issue asks for a
fresh session after an hour idle. This design drops it for Neo and for a worker resuming
its own todo. A fresh context (`startFreshContext`) would drop the discussion a follow-up
such as "do the second option" refers to, and neither has a durable handoff of it.

Between todos, `planKeptWorker` in `neo/todo-release.ts` normally releases an otherwise
reusable worker once its adapter's cache window expires. One session per matter
(`per_ask`) sets `keepsCold`: a compactable worker eligible for reuse stays available
past `cacheUntil`. A later todo in that matter can therefore run `compactBeforeReuse`
on a cold cache. Preserving that matter's session can cost a cold compaction.

The turn-end threshold is a best-effort target for the next cold read. Context can
stay larger when a turn's usage is incomplete, the adapter cannot compact (Claude Desktop), a
compaction is stopped, fails or times out, or the summary itself is large.

## Not changed

- The P1 path, coverage by open cards, ladders and escalation cards.
- Human input: it never waits for the round, and it stops a daemon compaction.
- How workers report; only when Neo hears about progress.

## Build steps

Each is one PR from `dev` with its tests. Estimates come from the named files' current size
and `system-map impact` over the files each step names.

1. **Wake rule.** `round-plan.ts`: per-line 10-minute rule, new stuck step as urgent,
   a shared gate for helper handoffs and root delivery, and room for urgent lines alongside the oldest overdue line;
   `tell.ts`: trigger planning on insertion; `round.ts`: the deadline wake and the rerun
   on overflow; `neo-wake-queue-repository.ts`: a replacement keeps the oldest held time;
   `coding/attention.ts`: merge to P1. Tests: a `turn.report` replaced every nine
   minutes still sends 10 minutes after the first; a `done` report does not send
   on settle. With a free helper, neither one five-minute-old chore nor six new chores
   start a model turn. Insert a lone non-chore P2 (`external.event` or
   `coding.pr_unowned`) just after a sweep. With subsequent sweeps disabled, observe
   delivery at ten minutes from insertion. Queue several overdue `external.event` lines
   larger than 4,096 bytes each, then insert a P1 worker question. The first round
   must show the question and the oldest event within 4,096 UTF-8 bytes. With P1 lines
   filling every round, an overdue line still sends in the first round after its deadline; a
   reported and a discovered stall each send at once and then follow the ladder; a merge
   sends at once. Estimate: 5 files, 110 lines, 310 test lines.
2. **Compaction policy.** Resolve both defaults in `neo/session-policy.ts`. Test
   independent overrides, invalid pairs and small windows. Carry optional final
   context through `drivers/codex-turn-reader.ts` and `drivers/types.ts`. Test
   older records, duplicates and a compaction after the last call.
   Estimate: 3 files, 65 lines, 140 test lines.
3. **Natural turn end.** Apply the soft threshold in `agent/context-budget-enforcement.ts`.
   For Codex use the latest newly completed turn in `neo/turn-recording.ts` with
   dependencies from `neo/service.ts`. Historical catch-up cannot trigger compaction.
   Check the turn is still current and idle before calling the adapter once. Test
   exactly 150k, 150k to 190k, 310k to 60k, incomplete usage, duplicate observations, human
   interruption and retry at the next natural end only. In `drivers/codex-desktop-adapter.ts`
   and `drivers/codex-app-server.ts`, an aborted compaction turn ends the wait, and the
   thread is reconciled before queued input. Tests on both Codex routes: a human message
   during compaction, aborted before the summary is saved, is delivered exactly once before
   the timeout, with no later success; a saved summary whose completion is missing counts as
   compacted; a completion after the timeout starts no second summary and does not stop the
   next turn.
   Estimate: 5 files, 170 lines, 360 test lines.
4. **Hard limit.** Wire the hard limit in `agent/query-options-builder.ts`,
   `agent/model-switch-handler.ts` and `drivers/codex-desktop-adapter.ts`. Test
   1M and 200k windows, a prior 10% setting, a model switch, Codex thread
   configuration and ordinary chats.
   Estimate: 3 files, 60 lines, 110 test lines.
