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
from progress (P2) and stuck state (P3). Two changes:

1. **One timing rule for P2 and P3.** A round with no eligible P1 line sends only when at
   least 10 minutes have passed since the last round message to this Neo session (the newest
   round entry in its mailbox). The `settled`, idle and 30-minute busy-grace arms of `mayStart`
   go away. A round with an eligible P1 line sends at once, as today, and carries every
   pending P2 and due P3 line with it. The existing 5-minute sweep picks up anything held
   back, so no new timer is needed.
2. **PR merges are decisions.** `coding.merge_confirmed` moves from P2 to P1
   (`neo/packs/coding/attention.ts`): a merge usually unblocks the next step.

What wakes Neo at once, unchanged or by rule 2: human messages and card answers (they never
enter the round); worker questions, blocked and failed reports (`worker.report`); failed or
needs-you turn reports; session errors; held or failing merges; merges; scheduled wakes Neo
set for itself. Everything else at P2 or P3, such as `worker.report` with kind `done`, other
`turn.report` lines and PR notices, waits for the next 10-minute window.

Codex threads take the same path. A Codex worker reports with the same `message.send` as any
other worker (`neo.workerQuestionReport` in `neo/service.ts`), and the round reads Neo's
idle state from `session.updated`, which every driver publishes. Nothing is driver-specific.

## 2. Compact when the cache is warm

One rule for workers and Neo, Claude and Codex alike:

- **At a natural turn end above 150k tokens, compact.** The turn's peak context comes from
  its turn fact (`WorkTurnFact.usage.context.peak`, `drivers/types.ts`). The cache is warm, so
  the summary reads cheaply. This replaces the current rule that nothing inside one todo is
  compacted by the daemon (`worker-token-cost.md`); `compactBeforeReuse` stays for reuse.
- **Mid-turn, only above 300k.** The hard limit is set to 300k tokens: for Claude sessions
  through the existing `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (`agent/query-options-builder.ts`),
  as the share of the model's window that 300k is; for Codex threads the daemon starts,
  through `model_auto_compact_token_limit`. A model whose window is smaller than 300k keeps
  its own limit.
- **Never otherwise.** No compaction below 150k, and none mid-turn below 300k.

Sessions whose adapter has no `compact` (Claude Desktop) are skipped; their own limit
applies.

Simulated on 30 days of real calls (optimistic: summary 15k, re-read 20k; conservative:
25k and 40k):

| Rule                         | Workers             | Neo                  |
| ---------------------------- | ------------------- | -------------------- |
| Turn end above 150k (chosen) | saves 7.1% to 16.5% | saves 31.8% to 43.1% |
| Turn end above 100k          | -2.6% to 17.2%      | 17.4% to 44.4%       |
| Hard mid-turn limit at 150k  | -37.8% to 5.8%      | -16.1% to 30.8%      |

150k at turn end is the only rule that saves in both cases for both. A hard limit at 150k
compacts in the middle of work on a cold cache and can cost more than it saves.

## 3. Start fresh after an hour idle

After one hour idle the prompt cache has expired, so the next turn re-reads everything at
full price and compacting first would too. Neo's next input after an idle hour goes to a
fresh context (`NeoService.restart`, `startFreshContext`); plan and memory context are
injected as on any start. A worker idle for an hour takes no new todo; a new worker does
(a new `idle` reason in `planCleanWorker`, `drivers/worker-compaction.ts`). A later round of
the same todo still goes to its own worker, as the role rules require.

## Not changed

- The P1 path, coverage by open cards, ladders and escalation cards.
- Human input: it never waits.
- How workers report; only when Neo hears about progress.

## Build steps

Each is one PR from `dev` with its tests.

1. **Wake rule.** Replace `mayStart` with the 10-minute rule; move
   `coding.merge_confirmed` to P1. Tests: a `done` report held 2 minutes after a round does
   not send on settle; it sends with the next P1 or after 10 minutes; a merge sends at once.
   Estimate: 3 files, 40 lines, 120 test lines.
2. **Turn-end compaction.** At a turn end whose peak context is above 150k, call the
   adapter's `compact` for workers and Neo. Tests: compacts at 151k, not at 149k, not
   without `compact`. Estimate: 3 files, 60 lines, 120 test lines.
3. **Hard limit at 300k.** Set the Claude percentage and the Codex token limit from 300k.
   Tests: the env and config values for a 1M and a 200k window. Estimate: 3 files, 40 lines,
   80 test lines.
4. **Fresh after idle.** Neo restarts on the first input after an idle hour; an idle worker
   gets the `idle` reason. Tests: 59 minutes reuses, 61 minutes starts fresh. Estimate: 3
   files, 50 lines, 100 test lines.
