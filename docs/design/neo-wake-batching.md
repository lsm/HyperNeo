# Neo wake batching and context compaction

Status: proposal, 2026-12-11. Design only. Paths without a prefix are under
`packages/daemon/src/lib/`.

## Why

In one month of real use, worker messages woke the main Neo session about 45,000 times.
About 20,000 of those turns did nothing, and they were about 21% of total spend. Each wake
re-reads Neo's whole conversation, so a wake that only says "still working" costs as much
as one that needs a decision.

The cause is in the attention round (`neo/attention/round-plan.ts`, `mayStart`). A P2 or P3
line may start a round when Neo's turn has just settled or Neo is idle. So every turn end
pulls in whatever progress has arrived since, and that delivery is itself a turn whose end
pulls in the next. Progress reports keep Neo turning even when none of them needs it.

The same size problem shows up inside each turn. Conversations grow until the model's own
limit compacts them mid-turn, on a cold or half-warm cache, while short idle gaps compact
nothing at all.

## 1. Wake at once only for decisions

The levels in `neo/attention/decide.ts` and the packs already separate "decide now" (P1)
from progress (P2) and stuck state (P3). Three changes in the round plan
(`neo/attention/round-plan.ts`):

1. **Progress waits for its own 10 minutes.** A round with no eligible P1 line sends only
   when its oldest pending P2 or due P3 line has waited at least 10 minutes (from when it
   was held or became due). That clock belongs to the line, so other rounds, P1 included,
   do not reset it. The `settled`, idle and 30-minute busy-grace arms of `mayStart` go
   away. A round that holds lines back schedules one wake at the oldest held line's
   deadline, replacing any earlier one, so progress arrives at 10 minutes. The 5-minute
   sweep stays as the fallback after a restart.
2. **A new stuck step is a decision.** The first tell of a `todo.blocked` or `todo.stalled`
   episode (told 0 times before) sends at once, as P1 does, whether a worker reported it or
   the round found it. Its later rungs keep their ladder (`todo.blocked` 4 h and 24 h,
   `todo.stalled` 4 h) and the 10-minute rule. An open card on the subject still covers
   it, as today.
3. **PR merges are decisions.** `coding.merge_confirmed` moves from P2 to P1
   (`neo/packs/coding/attention.ts`): a merge usually unblocks the next step.

A round that sends carries every pending line that fits the size budget. Room is reserved
first for the oldest line past its 10 minutes, then the render (`renderNeoRound`) adds P1
lines, then other overdue lines oldest first, then the rest. So an overdue line waits at
most one round after its deadline, even when P1 lines would fill every round. Lines left
out stay pending, and the round queues another round at once.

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

Inside a todo, and for Neo, one rule for Claude and Codex alike:

- **At a natural turn end above 150k tokens, compact.** The size is the turn's peak
  context (`WorkTurnFact.usage.context.peak`, `drivers/types.ts`). The cache is warm, so the
  summary reads cheaply. A turn whose usage is incomplete (`usageComplete` false) or
  unknown is not compacted: the next complete turn decides. A turn the daemon started to
  compact is not a natural turn end, so a compaction never triggers another.
- **Mid-turn, only above 300k.** For Claude sessions the daemon sets
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (`agent/query-options-builder.ts`) to the share of the
  model's window that 300k is. For Codex threads it adds `model_auto_compact_token_limit:
300000` to the `config` it already passes to `thread/start`
  (`drivers/codex-desktop-adapter.ts`). A model whose window is below 300k keeps its own
  limit.
- **Never otherwise.** Inside a todo and for Neo, no compaction below 150k and none
  mid-turn below 300k.

For Claude sessions the daemon already compacts between turns
(`agent/context-budget-enforcement.ts`, reason `turn-end`), at a share of the window set by
`autoCompactPercent`. For Neo and workers that threshold becomes 150k tokens, so a 10% share
of a 1M window no longer compacts at 100k; ordinary chat sessions keep the percentage.
Codex threads compact through the adapter's `compact` at the turn end.

Human input comes first. A compaction is a turn on the session, so input that arrives
during it would queue behind it. When the waiting input is human, the daemon stops the
compaction (the adapter's `stop`, as the stop button does) and runs the input on the
uncompacted context. Input from Neo or the daemon waits, at most the existing 180-second
compaction timeout (`WORKER_COMPACTION_TIMEOUT_MS`). A stopped, failed or timed-out
compaction is logged and leaves the context as it was; the next natural turn end decides
again, and there is no other retry.

Between todos the existing rule stays: a reused worker is compacted before a new todo
(`compactBeforeReuse`), whatever its size, because a new todo is a new job
(`worker-token-cost.md`). Sessions whose adapter has no `compact` (Claude Desktop) are
skipped; their own limit applies.

Simulated on 30 days of real calls (optimistic: summary 15k, re-read 20k; conservative:
25k and 40k):

| Rule                         | Workers             | Neo                  |
| ---------------------------- | ------------------- | -------------------- |
| Turn end above 150k (chosen) | saves 7.1% to 16.5% | saves 31.8% to 43.1% |
| Turn end above 100k          | -2.6% to 17.2%      | 17.4% to 44.4%       |
| Hard mid-turn limit at 150k  | -37.8% to 5.8%      | -16.1% to 30.8%      |

150k at turn end is the only rule that saves in both cases for both. A hard limit at 150k
compacts in the middle of work on a cold cache and can cost more than it saves.

## 3. No fresh session after an hour idle

**Scope change from #13245, for the human to accept at sign-off.** The issue asks for a
fresh session after an hour idle. This design drops it for Neo and for a worker resuming
its own todo. A fresh context (`startFreshContext`) would drop the discussion a follow-up
such as "do the second option" refers to, and neither has a durable handoff of it.

Idle workers between todos need nothing new. A kept worker is already released once its
adapter's cache window has passed (`planKeptWorker`, `neo/todo-release.ts`, using
`WorkAdapter.cacheUntil`: 5 minutes for Claude without the one-hour cache, an hour
otherwise), so a cold worker is not compacted for reuse.

Turn-end compaction keeps a cold re-read near 150k only on a best-effort basis. It stays
larger when a turn's usage is incomplete, the adapter cannot compact (Claude Desktop), a
compaction is stopped, fails or times out, or the summary itself is large.

## Not changed

- The P1 path, coverage by open cards, ladders and escalation cards.
- Human input: it never waits for the round, and it stops a daemon compaction.
- How workers report; only when Neo hears about progress.

## Build steps

Each is one PR from `dev` with its tests. Estimates come from the named files' current size
and `system-map impact` over the files each step names.

1. **Wake rule.** `round-plan.ts`: per-line 10-minute rule, new stuck step as urgent,
   reserved room for the oldest overdue line; `round.ts`: the deadline wake and the rerun
   on overflow; `coding/attention.ts`: merge to P1. Tests: a `done` report does not send
   on settle and sends at its 10-minute deadline without a sweep; with P1 lines filling
   every round, an overdue line still sends in the first round after its deadline; a
   reported and a discovered stall each send at once and then follow the ladder; a merge
   sends at once. Estimate: 3 files, 80 lines, 240 test lines.
2. **Turn-end compaction.** `context-budget-enforcement.ts` and its decision: 150k for Neo
   and workers; Codex workers at their turn end (`neo/turn-report.ts`); stop on human
   input. Tests: compacts at 151k, not at 149k; a 1M window at 10% does not compact at
   100k; not with incomplete usage; not after a compaction turn; a human input during
   compaction stops it and runs on the old context; a failed compaction leaves the context
   and retries only at the next turn end. Estimate: 4 files, 90 lines, 220 test lines.
3. **Hard limit at 300k.** `query-options-builder.ts` and `codex-desktop-adapter.ts`.
   Tests: the env value for a 1M and a 200k window; the Codex `thread/start` config.
   Estimate: 2 files, 30 lines, 80 test lines.
