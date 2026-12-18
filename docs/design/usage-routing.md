# Usage routing: start new work where quota is left, sized to the task

Checked against dev 3ba378422c.

## Result

One measurable result: a new worker start goes to the subscription with the most unused quota,
and runs at a model and effort sized to its task. Measured per todo, before and after (section 4).

## Baseline before automatic routing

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

Gaps in that baseline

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
| `roomOf` | one login's usage windows, `now` | the pace of each known window and the lowest as the score, behind or not, figures |
| `planReading` | the line's provider, a `work.adapters` plan usage (`fiveHour`, `weekly`, `reason`), `readAt` | a usage reading for that provider (as `pack.ts:141-145` builds today); `'unknown'` windows dropped |
| `taskSize` | `workKind`, estimate, `plan`, `producesFollowUp` | `small`, `medium` or `large`, and the rule |
| `proposeLine` | a line, the size, its provider's models with their tiers and efforts, the saved routes | up to two pairs to try in order: a matching route line's model and effort when it has one, then the tiered model with the fitted effort; each says whether it needs an adapter check; none when the provider has no tiers |
| `sizeLine` | a line, its proposals, their check results | the first proposal the catalog or the check accepts, else the original pair, unsized |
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

Each window gets a **pace**: how many times its plan's normal rate the login can run until that
window resets, so quota that would expire at reset is used first. Pace has no unit, so a 5-hour
window and a weekly window compare directly:

- weekly: `pace = (100 - used%) / days to reset / (100 / 7)`. A fresh week is 1.
- 5-hour: `pace = (100 - used%) / hours to reset / (100 / 5)`. A fresh window is 1. Hours to reset
  count at least 0.5, so a window seconds from reset cannot dominate.
- A window with no reset time counts its full length (7 days, 5 hours).

A login's score is the **lowest** known pace: when both windows are known the tighter one limits
it; with only one, that one scores. With neither, or a reading older than 15 minutes, the score
is unknown, never 0: it gets the ordinary pace 1, capped at the best known peer at its own route
position, as unknown room is today (`rank.ts:211-219`), so it is never first because of it.

Example: Claude at 82% weekly, resetting in 4 days, has pace 18 / 4 / 14.3 = 0.31; Codex at 15%,
resetting in 7 days, has 85 / 7 / 14.3 = 0.85, so Codex leads. If Claude's 5-hour window were
known at 40% with 2 hours left, its 5-hour pace would be 60 / 2 / 20 = 1.5, and the tighter weekly
0.31 would still score. A plan with only a 5-hour window, at 70% with 1 hour left, scores 30 / 1 /
20 = 1.5.

The full order (`rank.ts:220-228`): lines put behind by a gate go last; then a saved route's
position wins; the score orders only lines at the same route position (with no saved route, all
lines share one). The gates stay as they are: behind at weekly ≥ 95%, or 5-hour ≥ 90% not
resetting within 30 minutes; skipped at 100% in any window. `'unknown'` is never read as 0 or as
full.

The change is in `roomOf` (`rank.ts:113`): `percentPerDay` (`rank.ts:110`) becomes `pace` per
window and `perDay` becomes the minimum pace; `ORDINARY_PERCENT_PER_DAY` becomes pace 1. For
weekly-only plans the order is the same as today, because pace is weekly room per day divided by
a constant.

## 2. Plugging into the start target

With model routing enabled, Neo supplies a start adapter and optional place to
`neo.todo.add`. The daemon fills missing provider, model and effort from eligible lines
for that adapter. An adapter-only start compares this machine with every attached
daemon that offers the adapter. Each daemon supplies its own models and usage windows.
Rank remaining quota against its reset time per login. Keep the winning daemon on
the target and resolve its shared home on arrival. Explicit places and repository
work keep their placement. It uses the matter's repository and project, saved routes,
exclusions, holds, usage and task size. Unknown usage stays unknown. Explicit fields
constrain the choice. A fully specified target, a send, a bind or a desktop control
profile keeps its existing path. With routing disabled Neo supplies the identity.

- `neo.model.rank` takes optional `estimate`, `plan` and `producesFollowUp`, beside `kind`. When
  given, it sizes the task (section 3) and rewrites each candidate's model and effort from the size
  table before ranking, so rules (`allowed`, `rank.ts:69`) and holds (`rank.ts:158`) are checked
  on the model and effort that will actually run. Each sized line keeps the line Neo passed as
  `routedAs`. The order inside `rankLines` (`rank.ts:206-209`) becomes:
  1. Route lookup (`position`, `rank.ts:202`). For a sized line: find the route line matching
     `routedAs`, else the sized line, ignoring the candidate's effort in both, because `names`
     (`rank.ts:57`) requires equal efforts and Neo's lines may omit effort (`pack.ts:97`). For an
     unsized line (no tiers, or a refused proposal): exact `names` matching, effort included, as
     today, so a route at another effort never applies to it.
  2. Effective line: only for a sized line, when that route line has an effort, the route's model
     and effort are proposed first, then the table's pair (`proposeLine`). Saved efforts are not
     validated when saved (`preference-operations.ts:29-47`) and `skipReason` checks no model
     capability (`rank.ts:154-174`), so each proposed pair is checked against the model before
     ranking, the same way as a table pair: the catalog's effort list, or the adapter check passed
     in as data. A route effort the model does not publish is dropped and the line keeps the
     table's valid pair; if that fails too, the line keeps the original pair, unsized. The line is
     never skipped for it. An unsized line keeps its model and effort.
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
    after the todo was added would still start. A routed start sets `checked: true` in the
    existing scope (`NeoLineScope`), which the hook already receives unchanged through
    `runtime.ts:115` and `chooseLine` (`pack-selection.ts:54-61`); the hook then runs the skip
    checks even with no preferences. Ordinary calls leave it unset and keep the pass-through.
- To compare machines or drivers, Neo can invoke the on-demand `neo.model.rank`
  operation with a separate line naming each remote daemon and pass its `rankingId` with the complete target. Automatic starts
  record the winning line and reason without a separate call.

No new operation, table or service. Section Delivery lists the files and estimates.

## 3. Model and effort per task

Signals Neo already has when it adds a todo: `workKind`, the estimate (`files`, `lines`,
`testLines`, `steps`), `plan`, `producesFollowUp`. A pure `taskSize(kind, estimate, flags)` picks
the first matching row:

| Size | When |
|---|---|
| one size higher, capped at large | the assigned worker reported harder work since the previous automatic start |
| medium | estimate absent, or uncertain research (`investigate` on todos, also `research` in the ranking core) |
| large | kind `design`; or `plan: true`; or `producesFollowUp: true`; or files ≥ 4; or lines > 150; or steps ≥ 6 |
| small | files ≤ 1 and lines ≤ 50; or steps ≤ 2 |
| medium | everything else |

`testLines` does not affect size. Estimates are optional and fixed at creation.
An estimate, when present, must match the work kind.

The active worker can report a harder task with `report` using `kind: "done"`,
`harder: true` and a reason, or `hyperneo send <Neo> --harder <todo-id> <reason>`.
The report leaves the current session running. When model and effort were automatic,
the next fresh start of that todo uses the previous size plus one, from small to medium
or medium to large. Duplicate reports count once. Claiming the start consumes the flag
and records the new size, rule and ranking. A provider chosen automatically is
ranked again. An explicit or adapter-fixed provider stays fixed.

Size picks a **tier** and an effort. The core names no provider and no model:

| Size | Tier | Effort |
|---|---|---|
| small | cheap | low |
| medium | standard | medium |
| large | strong | high |

A tier belongs to one provider's models. A model's tier comes from:
1. the user-editable setting `modelTiers` in the `model-routing` pack: entries
   `{provider, model, tier}`, a list preference like `routes` (validated in
   `preference-operations.ts`); it wins; else
2. an optional `tier` field on the catalog entry (`ModelInfo`, `packages/shared/src/models.ts:5`),
   which a provider's catalog code may fill. The Anthropic catalog marks `sonnet` cheap and `opus`
   strong; no other catalog sets tiers in this change.

`proposeLine` looks only inside the candidate's own provider: it takes that provider's models with
the wanted tier; if none has it, the nearest tier above, then below (so with cheap and strong
only, medium takes strong). Among several, the catalog order decides. The effort is then fitted
to that model (below). So Codex small work goes to whatever Codex model the human or the catalog
marks cheap, and large work to the one marked strong; until one is marked, Codex lines are not
resized. The returned model id is the catalog's own id, so it resolves where the catalog came
from: on `FALLBACK_MODELS` that is `sonnet` and `opus` (`model-service.ts:70-104`), which
`findInModels` resolves (`model-service.ts:1506`); a dated `5-5` id would not
(`LEGACY_MODEL_MAPPINGS`, `model-service.ts:52`).

Other providers (OpenCode, OpenRouter, Copilot, local models, any user's own mix) follow the
same rule with no special case. A provider with one fixed model, with no tiered models, or whose
chosen model publishes no effort levels keeps its model and effort untouched: it is unsized and
takes part only in quota ranking, where unknown usage ranks as ordinary room. Copilot catalogs,
which publish their own Claude ids (`providers/anthropic-copilot/models.ts:5`), get tiers only from
their own entries, never from Anthropic's.

### Model eligibility and effort limits

Neo reads the existing global `model-routing` preference `rules` with
`pack.preferences.get` and proposes the complete updated list with
`pack.preferences.ask`. The human confirms the change. Existing `only` and
`never` filters still apply to work kinds, repositories and projects.

For example, add `{"line":{"provider":"anthropic","model":"haiku"},"minEffort":"medium","maxEffort":"high"}`
to keep a small release at medium or higher without restricting other models.
Use the catalog model ID or a recognized alias. On a model entry, `allow:false`
excludes it. If a provider has any `allow:true` entries, only those models are
eligible for that provider. Exclusion wins. A range alone leaves eligibility
unchanged. Sizing fits the effort to a supported level inside the inclusive
range, including saved routes and fallback models. An empty intersection skips
the model. An explicit effort is never silently changed.

Every provider has a fallback pair for automatic starts. Use its declared model
(`getModelForTier('default')` or the native catalog's `isDefault`) and medium
thinking effort, fitted to that model's supported levels. If the default model is
unavailable, use the first eligible catalog model. An untiered provider therefore
starts at medium effort even for a small estimate. A usable tier supplies both
model and effort from the size table. Medium prefers standard, then strong, then cheap.
Keep other eligible models in the ranking if a rule or hold excludes the preferred tier.
Explicit choices and saved model and effort pairs take precedence. Only peers that advertise a start catalog can win an adapter-only start.
A named remote place can still use a saved line on an older peer.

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
same `getAvailableModels('global')`, and reads `modelTiers` with its other preferences; both reach
the core as data. A saved route line with an effort still wins over the table for its kind.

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

Edits take the same path. Live `neo.todo.edit` runs through `wireNeoTodoMutations`
(`operations.ts:1100`), which replaces the edit handler and sends it to the DB writer
(`todo-mutation-operation.ts:66,318-334`); the writer plans again and then writes the patch and
the session target (`neo-todo-mutation-commit.ts:45-50,139-171`). An edit target is `start` or
`send` only (`todo-operations.ts:415`); `bind` stays on add. A todo that already has a target or a
dispatch ref is refused `has_work` (`neo-todo-mutation-planning.ts:225-240`), except a desktop
model edit, which merges into the existing target (`neo-todo-mutation-planning.ts:161-182`).

So: the mutation operation, which has the packs (`todo-mutation-operation.ts:49`), calls
`routingFor` for an edit carrying a target, with the todo and an optional `rankingId` on
`neo.todo.edit`, and passes the result to the writer as data. The writer applies it in the same
transaction as the session target, keyed on the target it actually writes
(`plan.desktopTarget ?? input.target`):
- a `start` equal to the routed target: `named.routing` is set to the passed record;
- a `send`: `named.routing` is removed;
- a desktop target (`desktopApps`): `named.routing` is removed. Desktop-control todos are not
  routed, on add or edit: their model comes from the desktop model choice
  (`desktop-worker-model-choice.md`), so `routingFor` returns nothing for them;
- a refused edit writes nothing, so the old record stays.

So no start is routed or recorded outside this one decision, and no record outlives its target.

The hook reads the size inputs from the draft itself (`named.workKind`, `estimate`, `plan`,
`producesFollowUp`), so size, rule and table are always recorded. It returns nothing for a
`send`, a `bind`, no target, or a desktop-control todo: only a new non-desktop start is routed. `line` is the stored start target as
given, so its `provider` is null when Neo left it out for a fixed-provider adapter
(`neo.todo.add.md:12`); the hook stays pure and does not resolve it. That does not affect
measuring. HyperNeo uses the provider locally and `hyperneo@daemon/provider` on a peer.
Each peer reports provider availability and quota windows separately. Other adapters
use `harness@daemon`. So the two Claude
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
which the pack keeps in memory by id for 15 minutes. For manually named targets a missing or expired id gives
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
- A saved preference for the size-to-tier-and-effort table; model tiers are a setting, the table is not. Changing it is a PR.
- Sizing from the diff of a PR under review, prices per token, or a cost budget.
- New usage readers, caches or polling.

## Delivery

Four PRs from `dev`, each after the previous one merges:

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
1. Pace: `roomOf` scores the lowest window pace, 5-hour included, and `byRoom` on the hook.
   Files: `usage-routing/rank.ts`, `pack.ts`, `neo.model.rank.md` (wording).
   Estimate: 3 files, 40 lines, 120 test lines. Tests: weekly-only order unchanged; 5-hour only
   scores; both known takes the tighter; a window seconds from reset is floored at 0.5 hours;
   unknown stays ordinary and never first.
2. Sizing. In the core: `size.ts` with the tier table, `proposeLine`, `sizeLine`, `chooseLines`.
   At the edge: the `modelTiers` preference type, the optional `tier` on `ModelInfo` with the
   Anthropic marks, the sizing inputs and `rankingId` on `neo.model.rank`, the catalog
   dependency, the prompt sentence. Files: `usage-routing/size.ts` (new), `usage-routing/index.ts`,
   `usage-routing/rank.ts` (route lookup and skip order for sized lines), `shared/src/models.ts`,
   `pack-contract.ts` (`modelTiers` in the preference kind union, `pack-contract.ts:148-158`),
   `preference-operations.ts`, `preference-value-text.ts`, `model-service.ts` (fallback marks),
   `anthropic-provider.ts` (live marks), `pack.ts`, `runtime.ts`, `neo.model.rank.md` (pass the
   sizing inputs and use the returned model and effort; passing `rankingId` on waits for PR 3).
   Estimate: 12 files, 230 lines, 330 test lines; the size and ranking tests run in shared with
   plain data, without a database.
   Tests: each size row, including two steps with `producesFollowUp` as large; a refused check
   ranks the original pair; a Codex line goes to the model `modelTiers` marks cheap for a small
   task and strong for a large one; a provider with only cheap and strong gives medium the strong
   one; a provider with no tiers, one model, or no effort levels keeps its model and effort and is
   still ranked by quota; a setting entry beats a catalog tier; the
   table rewrite keeps room order; a saved route still places a rewritten line; a rule or hold on
   the rewritten model skips it; a route line with an effort matches a candidate with another or
   no effort and gives its effort; a route naming only the sized model still places the line; a
   rule or hold on a route-effort line is checked on that line; an unsized line passed at
   `medium` is not given `high` by a saved route at `high` for the same model, also after a
   refused proposal; a saved route at `high` for a model publishing only `medium` keeps the
   table's `medium`, not the route's `high`, and the line is ranked, not skipped; a Copilot Claude line keeps its
   model and gets no Anthropic tier; a sized `sonnet` resolves against `FALLBACK_MODELS`, and there, with no effort
   list, the line keeps the passed model and effort; a hold or rule on
   `claude-sonnet-5-5` applies to a line sized to `sonnet`; a HyperNeo model publishing only
   `medium` gets `medium` for a small task; a `codex-desktop` effort its resolver refuses, a
   `claude-desktop` model outside the catalog and a line on another daemon each keep the passed
   model and effort; unknown usage stays unknown.
3. In the core: `routingRecord` and `loginOf` for a dispatch ref. At the edge: the `routingFor`
   hook, `rankingId` on `neo.todo.add` and `neo.todo.edit`, `named.routing` and the coding start
   rule. Files: `usage-routing/record.ts` (new), `pack-contract.ts`, `model-routing/pack.ts`,
   `todo-operations.ts` (input schemas), `todo-mutation-operation.ts` (the hook call),
   `neo-todo-mutation-commit.ts` (apply the record with the written target),
   `todo-add-operation.ts` (`AddInput` and the hook call before `admitNeoTodo`),
   `coding/session-target.ts`, `coding/stage-lines.ts` (effort on the line and in `sameLine`),
   `neo.todo.add.md` and `neo.todo.edit.md` (pass the `rankingId` from `neo.model.rank`).
   `checked` rides in `NeoLineScope`, so `runtime.ts` and `pack-selection.ts` need no change.
   Estimate: 10 files, 140 lines, 340 test lines.
   Tests: two rankings before one add record the one whose id was passed; no id still records
   size with `rankedFirst` and `admitted` null; a `send` or `bind` records nothing; through the registered `neo.todo.edit` (the writer path),
   reading back both the todo row and its session target: a targetless todo given a start target
   gets its routing; a removed todo with stale routing and no dispatch ref, restored with a start,
   gets the new record, and restored with a `send` has it removed; a retarget refused `has_work`
   leaves the old record; a desktop model edit leaves the merged desktop target unrouted; a
   desktop-control todo added with a start records nothing; a fixed-provider
   start that omits the provider records `provider: null`, and its login still comes from
   harness and daemon;
   `admitted` false when Neo picked another login; the start metric reads the dispatched login,
   not the admitted one, after a fallback; the same adapter started locally and on a paired daemon
   whose machine name differs gives two different logins, each matched to its own ranking; a todo
   with no dispatch ref counts as unknown; through the real `codingSessionTarget`, a
   sized Sonnet start with a saved Opus route and no effort starts on Sonnet; a held Sonnet at high
   falls back past an Opus line that a rule forbids at high only, onto an allowed line; with empty
   routes and rules, a target held after admission is skipped at start, exercised through the real
   wiring (the `runtime.ts` lines, `chooseLine`, the pack hook), not by calling the hook directly; a todo added through each add path is read by a start
   with its routing already present.
