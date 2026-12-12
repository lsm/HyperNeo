# Usage routing: start new work where quota is left, sized to the task

Checked against dev 3ba378422c.

## Result

One measurable result: a new worker start goes to the subscription with the most unused quota,
and runs at a model and effort sized to its task. Measured per todo, before and after (section 4).

## What exists

- `work.adapters {usage: true}` reads plan usage per adapter and machine: `fiveHour` and `weekly`,
  each `{usedPercent, resetAt}` or `'unknown'` (`PlanUsageSchema`,
  `packages/daemon/src/lib/drivers/claude-login-usage.ts:21`; Codex in `codex-login-usage.ts:80`).
- The `model-routing` pack ranks lines and is on by default (#13049).
  `neo.model.rank` (`packages/daemon/src/lib/neo/packs/model-routing/pack.ts:526`) ranks the lines
  Neo passes, judging usage per login: `loginOf` (`rank.ts:50`) is `harness@daemon`, so two
  Claude subscriptions on two machines and one Codex subscription are three logins.
- `rankLines` (`rank.ts:200`) with `byRoom`: a line is put behind when its weekly window is at 95%
  or more, or its 5-hour window is at 90% or more and does not reset within 30 minutes
  (`roomOf`, `rank.ts:113`). Among the rest, the most weekly room per day until reset leads:
  `(100 - weeklyUsed) / daysToReset` (`percentPerDay`, `rank.ts:110`). Unknown usage gets
  ordinary room, `min(100/7, best known peer)`, so it is never first because of it (`rank.ts:211`).
- Neo is told to call `neo.model.rank` with every machine and driver and take the first line
  (`packages/prompts/src/neo/tools/neo.todo.add.md:11`).
- Every todo has `named.workKind` and, except `coding.review`, an estimate `{files, lines,
  testLines, by}` or `{steps, by}`, fixed at creation (`packages/daemon/src/lib/neo/todo-work.ts`,
  stored as `named.workEstimate`).
- The usage ledger attributes tokens to `todo:<id>` (`usage.query groupBy: attribution`,
  `packages/daemon/src/lib/usage/query.ts`).

What it misses:

1. Nothing maps a task's size to a model and effort. Neo picks them by judgment for each todo.
2. The daemon's own start path ranks without room: `rankLines` hook calls `rank(..., false)` and
   passes candidates through when no route is saved (`pack.ts:519-524`). Only Neo's call to
   `neo.model.rank` uses room.
3. Nothing records which ranking a start followed, so routing and cost per task cannot be
   measured.

## 1. Remaining quota per subscription

Keep the current rule; it already uses quota that would expire at reset first. Example: a Claude
plan at 82% weekly that resets in 4 days has 18% / 4 = 4.5% a day; a Codex plan at 15% that
resets in 7 days has 85% / 7 = 12% a day, so Codex leads. A second Claude login with unknown
usage gets ordinary room capped at the best known peer, so it ties Codex and the known line goes
first.

| Windows known | Room per day | Put behind when |
|---|---|---|
| weekly and 5-hour | weekly room / days to weekly reset | weekly ≥ 95%, or 5-hour ≥ 90% not resetting within 30 min |
| weekly only | weekly room / days to weekly reset | weekly ≥ 95% |
| 5-hour only | unknown: ordinary room | 5-hour ≥ 90% not resetting within 30 min |
| neither, or reading older than 15 min | unknown: ordinary room | never |

The 5-hour window is a gate, not a score: it refills within hours, so its leftover is not quota
that expires for good. A weekly reset with no time counts as 7 days. A line at 100% in any window
is skipped. `'unknown'` is never read as 0 or as full. No code change here.

## 2. Plugging into the start target

The start target stays Neo's choice at `neo.todo.add`, after `neo.model.rank`. The changes:

- `neo.model.rank` takes optional `estimate`, `plan` and `producesFollowUp`, beside `kind`. When
  given, it sizes the task (section 3) and rewrites each candidate's model and effort from the size
  table before ranking, so rules (`allowed`, `rank.ts:69`) and holds (`rank.ts:158`) are checked
  on the model and effort that will actually run. Each sized line keeps the line Neo passed as
  `routedAs`; route position and `stopAtPercent` are looked up with `routedAs` (`position`,
  `rank.ts:202`), so a saved route still places it. For this lookup the candidate's effort is
  ignored, because `names` (`rank.ts:57`) requires equal efforts and Neo's lines may omit effort
  (`pack.ts:97`). When the matched route line has an effort, the line takes that route line's
  model and effort instead of the table's, so it always ends with an effort. Lines with no table
  column keep their own model. Usage is per login, not per model, so the rewrite never changes
  room. The result adds `size`, the rule
  that set it, and a `rankingId`.
- The pack's `rankLines` hook (`pack.ts:519`) passes `byRoom: true` when it ranks, so coding's own
  re-ranks (`rankCodingTargets`, `coding/stage-lines.ts:104`) also prefer room. With no saved
  route or rule it still passes candidates through, as #13049 decided.
- The coding start re-rank keeps the size. For a local HyperNeo coding start,
  `codingSessionTarget` (`coding/session-target.ts:52`) ranks the stored target together with
  every usable model (`codingStartAlternatives`, `stage-lines.ts:80`), so a saved Opus route
  without an effort would put Opus back ahead of a sized Sonnet. When the todo has
  `named.routing` (section 4), it ranks the stored target alone. The stored target moves only when that
  ranking skips it (held, exhausted, excluded); then the alternatives are ranked with the stored
  effort, as today.
- `neo.todo.add.md:11` and `neo.model.rank.md` gain one sentence each: pass the todo's estimate,
  plan and producesFollowUp flags, use the returned model and effort, and pass the returned
  `rankingId` to `neo.todo.add`. A target the human named stays.

No new operation, table or service. Section Delivery lists the files and estimates.

## 3. Model and effort per task

Signals Neo already has when it adds a todo: `workKind`, the estimate (`files`, `lines`,
`testLines`, `steps`), `plan`, `producesFollowUp`. A pure `taskSize(kind, estimate, flags)` picks
the first matching row:

| Size | When |
|---|---|
| large | kind `design` or `investigate`; or `plan: true`; or `producesFollowUp: true`; or files ≥ 4; or lines > 150; or steps ≥ 6 |
| small | files ≤ 1 and lines ≤ 50; or steps ≤ 2 |
| medium | everything else, including `coding.review` (no estimate) |

`testLines` does not count: tests are cheap to write next to a clear fix. Ambiguous work is caught
by kind and flags, because the estimate cannot show it.

The table, a constant in `size.ts`, keyed by provider. The Claude column applies only to lines
with `provider: 'anthropic'`, including its aliases `opus` and `sonnet` (`model-service.ts:70`).
Every other provider, including `anthropic-copilot` and `copilot-cli`, whose catalogs publish
other Claude ids (`providers/anthropic-copilot/models.ts:5`), keeps the model as passed and
only gets the table's effort:

| Size | `anthropic` lines | Codex and other lines |
|---|---|---|
| small | `claude-sonnet-5-5`, low | model as passed, low |
| medium | `claude-opus-5-5`, medium | model as passed, medium |
| large | `claude-opus-5-5`, high | model as passed, high |

Codex lines keep the model Neo passes, which comes from the human's own choice of Codex model, and
only the effort is sized. The table names no Codex model, so it never pins one a catalog does not
publish. A saved route line with an effort still wins over the table for its kind.

Examples: a typo fix (`coding.write`, 1 file, 2 lines) is small. One failing click (`operate`,
2 steps) is small. A one-file bug (1 file, 40 lines) is small. A 3-file feature of 120 lines is
medium. This design is large.

## 4. What is logged

One record per todo, `named.routing`, written in the same transaction as the todo. Before it
commits, `neo.todo.add` calls a new optional pure pack hook `routingFor(rankingId, target)`
beside `rankLines` (`packages/daemon/src/lib/neo/pack-contract.ts:261`) and puts the result in
the draft's `named`. `addTodo` stores `named` with the row, as it already does for
`workEstimate` (`neo-matter-repository.ts:401`), in both add paths (`neoTodoAddWrites` and
`recordNeoTodo`). So no start can see the todo without its routing, and a crash cannot leave one
without the other:

```json
{ "size": "small", "rule": "files<=1,lines<=50",
  "line": { "harness": "codex-desktop", "model": "<as passed>", "effort": "low", "daemon": null },
  "table": { "effort": "low" },
  "rankedFirst": { "harness": "codex-desktop", "daemon": null, "reason": "leads, most weekly room per day: ..." },
  "followed": true }
```

`neo.todo.add` takes an optional `rankingId`. `rankedFirst` is the first line of that ranking,
which the pack keeps in memory by id for 15 minutes. A missing or expired id gives
`rankedFirst: null`, so a ranking is never matched to the wrong todo. No migration: `named` is
an existing JSON column.

Measuring: tokens per todo come from `usage.query` with `groupBy: attribution`. Join on the todo
id and report, per week and per size, median and p90 weighted input and output, plus the share of
starts with `followed: true`. The week before release needs no fact: size is the same pure
function of the stored `named.workEstimate`, and the line is in the stored target. As a quality
guard, compare the share of todos that failed or needed `neo.todo.continue`, per size; if small
tasks get worse, raise the small row's effort.

## 5. Out of scope

- New re-ranking of a waiting todo at start time, or moving running work. A todo started after
  its prerequisites keeps the target chosen when it was added, except the existing coding skip
  fallback above.
- Comparing plans of different size: percent is treated alike across subscriptions.
- A saved preference for the size table. Changing the table is a PR.
- Sizing from the diff of a PR under review, prices per token, or a cost budget.
- New usage readers, caches or polling.

## Delivery

Two PRs from `dev`:

1. `size.ts`, the table, the sizing inputs and `rankingId` on `neo.model.rank`, `byRoom` on the
   hook, the `neo.model.rank.md` sentence. Files: `size.ts` (new), `rank.ts`, `pack.ts`,
   `neo.model.rank.md`.
   Estimate: 4 files, 110 lines, 180 test lines.
    Tests: each size row, including two steps with `producesFollowUp` as large; the
   table rewrite keeps room order; a saved route still places a rewritten line; a rule or hold on
   the rewritten model skips it; a route line with an effort matches a candidate with another or
   no effort and gives its effort; a Copilot Claude line keeps its model; unknown usage stays
   unknown.
2. The `routingFor` hook, `rankingId` on `neo.todo.add`, `named.routing` and the coding start
   rule. Files: `pack-contract.ts`, `model-routing/pack.ts`, `todo-operations.ts`,
   `coding/session-target.ts`, `neo.todo.add.md`.
   Estimate: 5 files, 60 lines, 160 test lines.
   Tests: two
   rankings before one add record the one whose id was passed; no id gives `rankedFirst: null`;
   `followed` false when Neo picked another login; through the real `codingSessionTarget`, a
   sized Sonnet start with a saved Opus route and no effort starts on Sonnet, and a held Sonnet
   falls back to the ranked alternatives; a todo added through each add path is read by a start
   with its routing already present.
