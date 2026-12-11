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
   do not reset it. When the round sends, it sends every pending line, so the next line
   starts a new 10 minutes. The `settled`, idle and 30-minute busy-grace arms of `mayStart`
   go away. The existing 5-minute sweep starts the round, so progress arrives 10 to 15
   minutes after its first line. That is acceptable for progress and needs no new timer.
2. **A new stuck step is a decision.** The first tell of a `todo.blocked` or `todo.stalled`
   episode (told 0 times before) sends at once, as P1 does, whether a worker reported it or
   the round found it. Its later rungs keep their ladder (`todo.blocked` 4 h and 24 h,
   `todo.stalled` 4 h) and the 10-minute rule. An open card on the subject still covers
   it, as today.
3. **PR merges are decisions.** `coding.merge_confirmed` moves from P2 to P1
   (`neo/packs/coding/attention.ts`): a merge usually unblocks the next step.

A P1 round carries every pending line with it. The render (`renderNeoRound`) orders P1
lines first, then lines past their 10 minutes, oldest first, then the rest. If the size
budget leaves an overdue line out, the round queues another round at once, so a stream of
P1 rounds cannot hold progress back.

What wakes Neo at once: human messages and card answers (they never enter the round);
worker questions, blocked and failed reports (`worker.report`); failed or needs-you turn
reports; a new blocked or stalled step; session errors; held, failing and confirmed merges;
scheduled wakes Neo set for itself. Everything else, such as `worker.report` with kind
`done`, other `turn.report` lines and PR notices, waits.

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
- **Never otherwise.** No compaction below 150k, and none mid-turn below 300k.

A compaction is a turn on the session, so input that arrives meanwhile queues behind it, as
any input does behind a turn. The wait is bounded by the existing 180-second compaction
timeout (`WORKER_COMPACTION_TIMEOUT_MS`). Neo skips the turn-end compaction when an input is
already queued; its next turn end decides again.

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

## 3. A fresh worker after an hour idle

After an hour idle the prompt cache has expired, so compacting a worker for reuse re-reads
its whole conversation at full price. A worker idle for an hour therefore takes no new
todo; a new worker does. `planCleanWorker` (`drivers/worker-compaction.ts`) gets an `idle`
reason, checked after the "same todo" rule and before compaction, so both callers
(`dispatch` in `neo/todo-runner.ts`, `reuseIdleWorker` in `drivers/work-operations.ts`) skip
the cold compaction. A later round of the same todo still goes to its own worker. A new
todo carries its own brief, so nothing is lost.

Neo does not reset after an idle hour. A fresh Neo context (`startFreshContext`) would drop
the discussion a follow-up such as "do the second option" refers to, and Neo has no durable
handoff of it. Turn-end compaction already keeps the cold re-read below 150k.

## Not changed

- The P1 path, coverage by open cards, ladders and escalation cards.
- Human input: it never waits.
- How workers report; only when Neo hears about progress.

## Build steps

Each is one PR from `dev` with its tests. Estimates come from the named files' current size
and the impact of `round-plan.ts`, `coding/attention.ts`, `worker-compaction.ts`,
`query-options-builder.ts` and `neo/service.ts`.

1. **Wake rule.** `round-plan.ts`: per-line 10-minute rule, new stuck step as urgent,
   overdue-first render and rerun on overflow; `coding/attention.ts`: merge to P1. Tests:
   a `done` report does not send on settle and sends at 10 minutes; a recurring P1 stream
   with an overflowing round still delivers an overdue line; a reported and a discovered
   stall each send at once and then follow the ladder; a merge sends at once. Estimate:
   2 files, 60 lines, 200 test lines.
2. **Turn-end compaction.** Workers at their turn end (`neo/turn-report.ts`), Neo at its
   own (`observeNeoTurn` in `neo/service.ts`). Tests: compacts at 151k, not at 149k, not
   with incomplete usage, not after a compaction turn, not for Neo with a queued input.
   Estimate: 3 files, 70 lines, 160 test lines.
3. **Hard limit at 300k.** `query-options-builder.ts` and `codex-desktop-adapter.ts`.
   Tests: the env value for a 1M and a 200k window; the Codex `thread/start` config.
   Estimate: 2 files, 30 lines, 80 test lines.
4. **Fresh worker after idle.** `worker-compaction.ts`. Tests: a worker idle 59 minutes is
   compacted and reused, one idle 61 minutes is replaced; a same-todo round after 61
   minutes still goes to its worker. Estimate: 1 file, 15 lines, 60 test lines.
