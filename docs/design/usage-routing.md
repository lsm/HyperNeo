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

## Shape: one pure core, thin daemon edges

The account and model choice is a small subsystem of its own: a folder of pure functions in
`packages/shared/src/usage-routing/`, with its tests in `packages/shared/tests/usage-routing/`.
Shared already carries `superpipe` and `fitThinking` (`packages/shared/src/thinking.ts`), and the
core needs nothing from the daemon, so web, CLI or another daemon pack can reuse it later. Every
function takes plain data and returns plain data. Nothing in the folder reads a database, a
catalog, a clock, a log, or the network: holds, usage readings, availability, the model catalog,
saved preferences and `now` are all arguments.

| Pure function | In | Out |
|---|---|---|
| `roomOf` | one login's usage windows, `now` | room per day, behind or not, figures |
| `planReading` | the line's provider, a `work.adapters` plan usage (`fiveHour`, `weekly`, `reason`), `readAt` | a usage reading for that provider (as `pack.ts:141-145` builds today); `'unknown'` windows dropped |
| `taskSize` | `workKind`, estimate, `plan`, `producesFollowUp` | `small`, `medium` or `large`, and the rule |
| `proposeLine` | a line, the size, its catalog entry or none | the sized model and effort to try, and whether it needs an adapter check |
| `sizeLine` | a line, its proposal, the check result or none | the proposal when the catalog fit or the check accepts it, else the original pair, unsized |
| `rankLines` | candidates, prefs, holds, usage, availability, `now` | ranked, skipped, exhausted |
| `loginOf` | a line or a dispatch ref plus provider | the login key |
| `routingRecord` | the draft, the target, a ranking or none | the `named.routing` record |

`chooseLines` composes `taskSize`, `proposeLine`, `sizeLine` and `rankLines` as one superpipe,
like `toNative` in `thinking.ts`. Its input includes `checks`: the result of each adapter check as
data, keyed by the proposed line. A caller with plain data gets the whole decision in one call.

The daemon keeps only edges, each a thin adapter that reads or writes and then calls the core:
the pack's existing superpipe (`pack.ts:368`) reads prefs, holds, provider and adapter usage,
availability and the catalog, and takes the clock. It calls the pure `taskSize` and
`proposeLine` first; for each proposal that needs a check (a `codex-desktop` model outside the
catalog) it runs that adapter's `resolveStartConfiguration` (`codex-desktop-adapter.ts:2363-2366`)
and records accepted or refused. Then it calls `chooseLines` with those `checks`. A refused
proposal ranks with the original pair, unsized. `neo.todo.add` calls `routingRecord` and stores its result; the coding
start passes its candidates through the same core.

What is already pure today, honestly:
- `rank.ts` (237 lines) is pure already: `now`, usage, holds and availability are arguments, and it
  imports only types plus the `THIS_MACHINE` constant from `pack-contract.ts`. It moves to the
  core as is; `NeoLine`, `NeoLineScope`, `NeoLineRanking` and `THIS_MACHINE` move with it and
  `pack-contract.ts` re-exports them, so no caller changes.
- The window conversion inside `driverAccess` (`pack.ts:121`) is pure but tied to the daemon's
  `WorkAdaptersResultSchema` type. It is split out as `planReading` over a plain input type; the
  availability part stays in the pack.
- `held.ts` (`onLineHeld`) is pure too, but it decides when to tell Neo about a held worker, not
  which account to choose, so it stays in the pack and imports `names` from the core.
- Everything else in `pack.ts` is edge: the SQL in `readCooldowns` and `readHolds`, provider
  sign-in and usage reads with their cache, the adapter reads, and the attention scan.

## 1. Remaining quota per subscription

Keep the current rule; it already uses quota that would expire at reset first. Example: a Claude
plan at 82% weekly that resets in 4 days has 18% / 4 = 4.5% a day; a Codex plan at 15% that
resets in 7 days has 85% / 7 = 12% a day, so Codex leads. The full order (`rank.ts:220-228`):
lines put behind by a quota gate go last; then a saved route's position wins; room per day orders
only lines at the same route position (with no saved route, all lines share one). A second Claude
login with unknown usage gets ordinary room capped at the best known peer at its own position, so
next to Codex it ties and the known line goes first.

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
  `routedAs`. The order inside `rankLines` (`rank.ts:206-209`) becomes:
  1. Route lookup (`position`, `rank.ts:202`): find the route line matching `routedAs`, else the
     sized line, ignoring the candidate's effort in both, because `names` (`rank.ts:57`) requires
     equal efforts and Neo's lines may omit effort (`pack.ts:97`).
  2. Effective line: when that route line has an effort, the line takes the route line's model and
     effort instead of the table's, so it always ends with an effort.
  3. `skipReason` (`rank.ts:208`) on the effective line, with the matched route line's
     `stopAtPercent`, so rules and holds judge what will run.

  Lines with no table column keep their own model. Usage is per login, not per model, so the
  rewrite never changes room. The result adds `size`, the rule that set it, and a `rankingId`.
- The pack's `rankLines` hook (`pack.ts:519`) passes `byRoom: true` when it ranks, so coding's own
  re-ranks (`rankCodingTargets`, `coding/stage-lines.ts:104`) also prefer room. With no saved
  route or rule it still passes candidates through, as #13049 decided.
- The coding start re-rank keeps the size. For a local HyperNeo coding start,
  `codingSessionTarget` (`coding/session-target.ts:52`) ranks the stored target together with
  every usable model (`codingStartAlternatives`, `stage-lines.ts:80`), so a saved Opus route
  without an effort would put Opus back ahead of a sized Sonnet. When the todo has
  `named.routing` (section 4), it ranks the stored target alone. The stored target moves only when that
  ranking skips it (held, exhausted, excluded); then the alternatives are ranked with the stored
  effort. Two fixes make that fallback safe:
  - Effort travels with the line. `codingCandidateLine` (`stage-lines.ts:55-75`) builds the ranked
    line without effort, and `sameLine` (`stage-lines.ts:98`) matches without it, so a rule that
    forbids Opus at high would miss. Both now carry and compare the target's effort, so rules and
    holds judge the effort that is dispatched.
  - Eligibility always runs. With no saved route or rule, the hook passes candidates through
    without checking holds or exhaustion (`pack.ts:519-524`), so a Sonnet that went into cooldown
    after the todo was added would still start. A routed start calls the hook with `checked: true`,
    which runs the skip checks even then; ordinary calls keep the pass-through.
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

The table, a constant in the core's `size.ts`, keyed by provider. The Claude column applies only to lines
with `provider: 'anthropic'`. It writes the family aliases `sonnet` and `opus`, not dated ids:
aliases resolve in the live catalog and in `FALLBACK_MODELS` (`model-service.ts:70-104`, through
`findInModels`, `model-service.ts:1506`), while a `5-5` id has no `LEGACY_MODEL_MAPPINGS` entry
(`model-service.ts:52`) and would fail a start on the fallback list.

Matching uses catalog ids, starts use what resolves. Holds, rules and saved routes name catalog
ids (`readHolds`, `pack.ts:251`), and `names` and the hold check compare models exactly
(`rank.ts:54`, `rank.ts:162`). So for ranking, a sized alias is replaced by its catalog id
(`findInModels` over the pack's model list), and only the returned line carries the alias, as
`codingCandidateLine` already does (`coding/stage-lines.ts:55-75`).

Effort is checked per model before it is used, with one rule per place:
- A local line whose model is in the local catalog (`getAvailableModels('global')`, the same list
  coding uses, `runtime.ts:128`): the sized effort is fitted to the entry's `effortLevels` or
  `codexReasoning.levels` (`packages/shared/src/models.ts:22-23`) with `fitThinking` `'up'`
  (`packages/shared/src/thinking.ts:134`): the highest published effort at or below it, else the
  lowest published. A model that publishes only `medium` gets `medium`. When the entry lists no
efforts (the `sonnet` and `opus` entries of `FALLBACK_MODELS` have neither field, and
`fitThinking` returns undefined for an empty list, `thinking.ts:139`), fitting fails and the line
keeps the model and effort Neo passed, unsized.
- A local `codex-desktop` line whose model is not in that catalog: the pair is checked with its
  `resolveStartConfiguration`, which validates per-model efforts (`codex-desktop-adapter.ts:2363`).
- Anything else (a model in no catalog, an adapter without that hook, or a line on another
  daemon, for which `work.adapters` has no resolver): the line keeps the model and effort Neo
  passed, unsized, and the result says `unsized` for it.

The pack gets the catalog through one new dependency, `models`, wired in `runtime.ts` from the
same `getAvailableModels('global')`.

Every other provider, including `anthropic-copilot` and `copilot-cli`, whose catalogs publish
other Claude ids (`providers/anthropic-copilot/models.ts:5`), keeps the model as passed and
only gets the table's effort:

| Size | `anthropic` lines | Codex and other lines |
|---|---|---|
| small | `sonnet`, low | model as passed, low |
| medium | `opus`, medium | model as passed, medium |
| large | `opus`, high | model as passed, high |

Codex lines keep the model Neo passes, which comes from the human's own choice of Codex model, and
only the effort is sized. The table names no Codex model, so it never pins one a catalog does not
publish. A saved route line with an effort still wins over the table for its kind.

Examples: a typo fix (`coding.write`, 1 file, 2 lines) is small. One failing click (`operate`,
2 steps) is small. A one-file bug (1 file, 40 lines) is small. A 3-file feature of 120 lines is
medium. This design is large.

## 4. What is logged

One record per todo, `named.routing`, written in the same transaction as the todo.
`neo.todo.add` runs through `wireNeoTodoAdd` (`todo-operations.ts:1314`,
`todo-add-operation.ts:159`), whose `execute` has the packs. Before `admitNeoTodo`
(`todo-add-operation.ts:129`) picks a write path, it calls a new optional pure pack hook
`routingFor({rankingId, draft, target})` beside `rankLines`
(`packages/daemon/src/lib/neo/pack-contract.ts:261`) and puts the result in `draft.named`. Both
paths (`neoTodoAddWrites` in the DB writer and `recordNeoTodo`) then store `named` with the row,
as `addTodo` already does for `workEstimate` (written at `neo-matter-repository.ts:1256`, read back at `:401-403`); neither needs the
pack. So no start can see the todo without its routing, and a crash cannot leave one without the
other.

The hook reads the size inputs from the draft itself (`named.workKind`, `estimate`, `plan`,
`producesFollowUp`), so size, rule and table are always recorded. It returns nothing for a
`send`, a `bind` or no target: only a new start is routed. `line` is the stored start target as
given, so its `provider` is null when Neo left it out for a fixed-provider adapter
(`neo.todo.add.md:12`); the hook stays pure and does not resolve it. That does not affect
measuring: `login` is `loginOf` (`rank.ts:50`), which uses the provider only for a local HyperNeo
line, whose target must name one, and otherwise uses `harness@daemon`. So the two Claude
subscriptions and Codex stay apart:

```json
{ "size": "small", "rule": "files<=1,lines<=50",
  "line": { "harness": "codex-desktop", "provider": null, "model": "<as passed>", "effort": "low", "daemon": null },
  "login": "codex-desktop@",
  "table": { "effort": "low" },
  "rankedFirst": { "harness": "codex-desktop", "provider": null, "daemon": null, "login": "codex-desktop@", "reason": "leads, most weekly room per day: ..." },
  "admitted": true }
```

`neo.todo.add` takes an optional `rankingId`. `rankedFirst` is the first line of that ranking,
which the pack keeps in memory by id for 15 minutes. A missing or expired id gives
`rankedFirst: null` and `admitted: null` (unknown), so a ranking is never matched to the wrong
todo. `admitted` is true when the admitted target's `login` equals `rankedFirst.login`; it measures
Neo's adherence at admission only. The start itself can still move (the coding fallback above), so
the start metric compares `rankedFirst.login` with the login of the worker actually dispatched.
That login is `loginOf` (`rank.ts:47-51`) of the todo's own dispatch ref in `neo_todo_sessions`
(keyed by todo id; its `ref` carries `adapter` and `daemon`, as `pack.ts:193-195` already reads)
plus the provider of the started target. The ref is used, not the start record: only a local
start calls `recordStarted` (`work-operations.ts:876-935`), and a forwarded start gets its
`daemon` back only on the returned ref (`stampWork`, `places.ts:102-104`), while the receiving
daemon stores its own machine name. A todo with no ranking, no dispatch ref, or a HyperNeo ref
without a provider counts as unknown, never as followed or not. No migration: `named` is
an existing JSON column.

Measuring: tokens per todo come from `usage.query` with `groupBy: attribution`. Join on the todo
id and report, per week and per size, median and p90 weighted input and output, plus the share of
todos with `admitted: true` and the share of starts whose dispatched login was ranked first. The week before release needs no fact: size is the same pure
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

Three PRs from `dev`, each after the previous one merges:

0. Move the pure core, no behaviour change. `rank.ts` and the line types move to
   `packages/shared/src/usage-routing/`, `planReading` is split out of `driverAccess`, and
   `pack-contract.ts`, `pack.ts`, `held.ts` import from the core. `packages/shared/package.json`
   gains the subpath export `"./usage-routing": "./src/usage-routing/index.ts"`. The tests that
   import `rank.ts` directly switch to `@hyperneo/shared/usage-routing` with no other change:
   `neo-model-routing-pack.test.ts:6-10` and `tests/unit/helpers/coding-lines.ts:6-7`. Only the
   pure part of `neo-model-routing-room.test.ts` (lines 1-210, which call `rankLines` with plain
   data) moves to `packages/shared/tests/usage-routing/`; its database suite (from line 211,
   `neo.model.rank`) stays in the daemon. All daemon tests must pass unchanged otherwise.
   Files: `usage-routing/rank.ts` and `index.ts` (moved and new), `shared/package.json`,
   `pack-contract.ts`, `pack.ts`, `held.ts`, `model-routing/rank.ts` (removed).
   Estimate: 7 files, 45 changed lines plus 240 moved; tests: 3 files with import edits, about
   200 test lines moved, 0 new.
1. In the core: `size.ts` with the table, `proposeLine`, `sizeLine`, `chooseLines`. At the edge: the sizing
   inputs and `rankingId` on `neo.model.rank`, `byRoom` on the hook, the catalog dependency, the
   `neo.model.rank.md` sentence. Files: `usage-routing/size.ts` (new), `usage-routing/index.ts`,
   `usage-routing/rank.ts`, `pack.ts`, `runtime.ts`, `neo.model.rank.md`.
   Estimate: 6 files, 150 lines, 250 test lines, including a refused check ranking the original
   pair; the size and ranking tests run in shared with
   plain data, without a database.
   Tests: each size row, including two steps with `producesFollowUp` as large; the
   table rewrite keeps room order; a saved route still places a rewritten line; a rule or hold on
   the rewritten model skips it; a route line with an effort matches a candidate with another or
   no effort and gives its effort; a route naming only the sized model still places the line; a
   rule or hold on a route-effort line is checked on that line; a Copilot Claude line keeps its
   model; a sized `sonnet` resolves against `FALLBACK_MODELS`, and there, with no effort
   list, the line keeps the passed model and effort; a hold or rule on
   `claude-sonnet-5-5` applies to a line sized to `sonnet`; a HyperNeo model publishing only
   `medium` gets `medium` for a small task; a `codex-desktop` effort its resolver refuses, a
   `claude-desktop` model outside the catalog and a line on another daemon each keep the passed
   model and effort; unknown usage stays unknown.
2. In the core: `routingRecord` and `loginOf` for a dispatch ref. At the edge: the `routingFor`
   hook, `rankingId` on `neo.todo.add`, `named.routing` and the coding start rule. Files:
   `usage-routing/record.ts` (new), `pack-contract.ts`, `model-routing/pack.ts`, `todo-operations.ts` (input schema),
   `todo-add-operation.ts` (`AddInput` and the hook call before `admitNeoTodo`),
   `coding/session-target.ts`, `coding/stage-lines.ts` (effort on the line and in `sameLine`),
   `neo.todo.add.md`.
   Estimate: 8 files, 100 lines, 240 test lines.
   Tests: two rankings before one add record the one whose id was passed; no id still records
   size with `rankedFirst` and `admitted` null; a `send` or `bind` records nothing; a fixed-provider
   adapter records its provider;
   `admitted` false when Neo picked another login; the start metric reads the dispatched login,
   not the admitted one, after a fallback; the same adapter started locally and on a paired daemon
   whose machine name differs gives two different logins, each matched to its own ranking; a todo
   with no dispatch ref counts as unknown; through the real `codingSessionTarget`, a
   sized Sonnet start with a saved Opus route and no effort starts on Sonnet; a held Sonnet at high
   falls back past an Opus line that a rule forbids at high only, onto an allowed line; with empty
   routes and rules, a Sonnet held after admission is skipped at start; a todo added through each add path is read by a start
   with its routing already present.
