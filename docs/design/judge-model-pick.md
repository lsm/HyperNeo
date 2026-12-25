# A small judge model picks each worker's model and effort

Status: proposed. This page changes no runtime behavior.

## Problem

When Neo starts a worker without naming a model, the model-routing pack sizes the task with fixed
rules and maps the size to a model tier and effort through a fixed table
([usage routing](usage-routing.md), section 3):

- `taskSize` (`packages/shared/src/usage-routing/size.ts:28-50`) returns `large` for kind
  `design`, `plan: true`, `producesFollowUp: true`, files ≥ 4, lines > 150 or steps ≥ 6; `small`
  for one file and ≤ 50 lines or ≤ 2 steps; otherwise `medium`.
- `table` (`size.ts:15-19`) turns the size into a tier order and effort: large is strong tier
  first at high effort.
- `proposeLine`, `proposalsFor` and `sizeLine` (`size.ts:69-169`) rewrite each candidate line to
  that tier; `chooseLines` (`size.ts:171-184`) runs them and then `rankLines`.

The rules read flags, not the work. A desktop release with three steps was classed `large` only
because it produces a follow-up: `producesFollowUp` returns `large` at `size.ts:40`, before the
step count is read. So a routine operation asked for the strong tier at high effort. Adding a
rule or banning a model would patch this one case and break another. The owner wants HyperNeo to
judge what each piece of work needs.

## Change

Usage still decides which lines may take work. A small judge model then reads the task and picks
one of those lines, with its model and effort. The size rules and the table are deleted, not kept
beside the judge.

1. Eligible lines. `rankStart` (`packages/daemon/src/lib/neo/packs/model-routing/pack.ts:559`)
   walks the same catalog models of the target's harness as today. Today it makes one candidate
   per model at a single fitted effort (`pack.ts:567`, `pack.ts:641-648`). Instead it makes one
   candidate per (model, effort) pair, for every effort the model publishes. A model that
   publishes no effort levels gives one pair at medium, the default it gets today
   (`pack.ts:641-648`). A saved route line
   that names an effort gives only that pair (`pack.ts:632-648`). For a local `codex-desktop`
   target, `modelTiers` entries outside the catalog stay candidates once the adapter check accepts
   them, as today (`size.ts:79-88`, `pack.ts:394-404`). `rankLines` then filters and orders the
   pairs unchanged: holds, line rules (effort limits included), sign-in, driver health, usage room
   and saved route order. Every `ranked` pair is eligible and goes to the judge; `skipped` pairs
   never do.
2. Judge. One call with the task and all eligible pairs as a numbered list, in `rankLines` order.
   It returns `{ "line": <number>, "reason": "<one sentence>" }`.
3. Check. The number must be on the list. Any other reply is a failure (below). The judge can
   never add a line, model or effort.
4. Start. The picked pair becomes the start target. It is put first in the ranking with the
   judge's sentence as its reason, so the existing routing record stores it as
   `rankedFirst.reason` (`packages/shared/src/usage-routing/record.ts:44-53`). That record, on the
   todo, is where the owner or Neo reads why a model was picked. The record also stores the
   judge call's tokens, `judgeTokens: { input, output }`, read from the usage on the SDK reply
   (`runOneShotModel` returns it beside the text). A harder restart replaces the routing record
   (`packages/daemon/src/storage/repositories/neo-todo-runner-state.ts:240`), so its new record
   adds the previous record's `judgeTokens` to its own call's. The field is the todo's running
   total. That is the one new field. No UI change.

Saved routes change meaning in one way: they no longer force the first line. Each pair's saved
route position is given to the judge as a number, or "not in a route". The judge module computes
it as `rankLines` does (`routeFor` and `names`, `rank.ts:266-269`), because `rankLines` writes
it into a reason only for the first line (`rank.ts:257-262`). The prompt asks it to keep that order unless the work clearly needs a stronger or cheaper line. Rules
and holds still remove lines, so a forbidden line is never offered.

Explicit choices still win. When Neo or the human names a model or an effort, `rankStart` keeps
today's pinned path (`pack.ts:386-393`), and the judge does not run. When provider, model and
effort are all named, `neo.todo.add` skips `rankStart` entirely, as today
(`packages/daemon/src/lib/neo/todo-add-operation.ts:292-298`). Desktop-control todos stay outside
routing ([desktop worker model choice](desktop-worker-model-choice.md)).

### Limiting a model to some kinds of work

The owner can say that a model only takes certain kinds of work. This is a hard limit, unlike a
saved route, and it needs no new setting, field or UI. An entry in the existing `rules` setting
already takes `only` and `never` with a list of work kinds
(`packages/daemon/src/lib/neo/preference-operations.ts:40-75`), and `rankLines` skips a line that
breaks one as "excluded by a rule" (`allowed`, `rank.ts:123-135`). For example, this keeps one
model to small chores:

```json
{
  "line": { "provider": "glm", "model": "<model id>" },
  "only": { "kinds": ["investigate", "operate", "coding.verify"] }
}
```

- The rule names no effort, so it removes every (model, effort) pair of that model before the
  judge runs. The judge never sees them, and cannot pick GLM for `coding.write` or `design`.
- The names are the todo's work kinds: `general`, `investigate`, `operate` and `design`
  (`packages/daemon/src/lib/neo/todo-work.ts:11-16`), and `coding.write`, `coding.review` and
  `coding.verify` (`packages/daemon/src/lib/neo/packs/coding/stage-lines.ts:27-43`). Research is
  `investigate`.
- A rule names one model. To limit a whole provider, each of its models gets this rule and a
  separate `allow: true` rule. Unlisted models of that provider, later ones included, are then
  excluded (`modelAllowed`, `rank.ts:112-121`).
- If no pair is left, the start is refused with `identity_required`, as today. A target that names
  provider, model and effort skips ranking, so the rule does not stop it, also as today.

What is missing is that Neo is not told. The `pack.preferences.ask` prompt describes rules with
only `allow`, `minEffort` and `maxEffort` (`packages/prompts/src/neo/tools/pack.preferences.ask.md:4`).
It gets `only` and `never` with the work kind names.

### Which model judges

The owner can set the judge model. One new global setting, `judgeModel?: { provider, model }`,
sits beside the default model (`model`, `modelProvider`) and the desktop control models in
`GlobalSettings` (`packages/shared/src/types/settings.ts:216-246`). It is edited on Settings →
Models, in a "Judge model" row under "Default Model" that reuses that row's model picker and its
`updateGlobalSettings` save (`packages/web/src/components/settings/ModelsSettings.tsx:1242-1252`,
`1386-1411`, `1615-1625`). A Clear button removes it and returns to the default. It stores no
thinking level, because the judge always runs with thinking off. No operation is added, so Neo
does not change it.

The judge model is the first of these that exists:

1. The `judgeModel` setting.
2. The Sonnet or Terra model on the provider Neo's root session is running on now: that
   session's `config.provider`, which follows a fallback switch. The saved preference
   (`NeoService.modelPreference`, `packages/daemon/src/lib/neo/service.ts:809`) would not follow
   it, because `effectiveNeoPreference` returns the saved entry first
   (`packages/daemon/src/lib/neo/model-preference.ts:110-111`).
   - On `anthropic`, the catalog entry whose `alias` is `sonnet`. The Claude SDK lists that alias
     for every account that can use Sonnet and resolves it to the current Sonnet; the catalog
     keeps the resolved id (`packages/daemon/src/lib/providers/anthropic-provider.ts:517-526`).
   - On `anthropic-codex` (OpenAI through Codex), the newest Terra: among usable catalog entries
     (`usableModels`, `packages/daemon/src/lib/usable-models.ts:3`) whose id ends in `-terra`, the
     one with the highest version. Versions compare as numbers, part by part, so `gpt-6.1-terra`
     beats `gpt-5.6-terra`, and catalog order does not matter. With a ChatGPT sign-in the catalog
     is the account's discovered list, which offers `gpt-6.1-terra` and hides `gpt-5.6-terra`.
     Only the built-in list stops at 5.6 (`packages/daemon/src/lib/providers/codex-models.ts:3-15`),
     because it is written by hand. It stands in for an API key sign-in, or when discovery fails
     with no saved list (`anthropic-to-codex-bridge-provider.ts:494-547`, `840-843`); the newest
     Terra known is then 5.6.
   - On any other provider, or when the account's catalog has no such entry, this step gives
     nothing.
3. The system default model: `model` and `modelProvider`, resolved in the catalog the way new
   sessions resolve them (`pickCatalogModel`,
   `packages/daemon/src/lib/session/new-session-model.ts:78`).
4. Neo's current model: the root session's `config.provider` and `config.model`. Every working
   setup has a running Neo, including setups whose workers are all desktop apps, so this always
   exists.

The steps test only whether a model is set or listed, never whether it answers. The judge runs
through `runOneShotModel` (`packages/daemon/src/lib/agent/one-shot-model.ts:134`) with no tools and
thinking off. The names `sonnet` and `terra` are the only hard-coded model names, because the
owner chose them.

The trade-off: today routing needs no model call, and after this change it does. When the chosen
judge model cannot answer, automatic starts and harder restarts are refused with
`model_judge_failed` until it can, even if worker providers have room and a later step's model
could answer. The refusal names the judge model and the step that chose it, so the owner can
change the setting. A todo that names its model still starts. The design accepts this rather than
try the next step or add a second judge.

### What the judge sees

- The todo: work kind, title, instruction (the first 4,000 characters), done-when, the estimate
  and the `plan` and `producesFollowUp` flags as plain facts, and the repository.
- After a harder report, the line that was not enough and the worker's report. This replaces the
  "one size higher" rule (`size.ts:34-35`, `todo-runner.ts:1018-1019`).
- Each eligible pair: harness, machine (`daemon`, or this machine), provider, model, its tier label when known (catalog `tier` or the
  owner's `modelTiers` setting), effort, saved route position, and the reason `rankLines` writes.

The prompt is one file in `packages/prompts`. It asks for the cheapest line and lowest effort that
will finish the work well, and more when the work is ambiguous or high-stakes.

### Failure, timeout, cost and latency

- Failure. An error, a 10-second timeout or an invalid pick refuses the start with
  `model_judge_failed: <cause>`. The reason goes back through the path `identity_required` already
  uses (`todo-add-operation.ts:314`, `todo-runner.ts:1035`). Neo sees it and can retry or name a
  model. No fixed rule picks a line in its place, and no other judge model is tried.
  When the cause is a usage limit that names its reset, a todo that already exists, or one a
  schedule opens, waits until a minute after that reset and then asks the judge again.
- Cost. About 2,000 input and 150 output tokens per automatic start, on the judge model's
  provider.
- Latency. One one-shot call per automatic start, capped at 10 seconds. Named targets and
  desktop-control todos add nothing.

## What is removed

- `taskSize`, `table`, `sizeEffort`, `proposeLine`, `proposalsFor`, `sizeLine` and `chooseLines` in
  `size.ts`, and the `Task` size fields on `Choice`. The external desktop-model check moves into
  building the candidates.
- `sizeRanking`'s sizing branch in `pack.ts` and `harderFrom` sizing in `rankStart`.
- `size`, `rule` and `table` in the routing record.
- The `estimate`, `plan` and `producesFollowUp` inputs of `neo.model.rank`. It keeps ranking
  lines, and the result loses `size` and `rule`. The Wire PR already stops its `execute`
  (`pack.ts:731-739`) from passing `task` to `rank`, and drops the `neo.model.rank.md:4` sentence
  that tells Neo to pass the flags and use the returned model, so the table decides nowhere after
  Wire. The Delete PR removes the unused schema fields.
- The text that says the daemon sizes work: `neo.todo.add.md:10-11`, `neo.model.rank.md:4`, the
  harder note added to automatic starts (`todo-runner.ts:757`, "moves up one size") and the
  harder refusal (`packages/daemon/src/storage/repositories/neo-worker-report-write.ts:69`,
  "automatically sized todo"). In [usage routing](usage-routing.md), the title, the result
  (line 8), sections 2 and 3, and section 4's `size`, `rule` and `table` record and per-size
  measuring get a pointer to this page.
- The verify skill's size checks in `.claude/skills/verify/usage-routing-record.ts` (`size` and
  `rule` at lines 108, 144, 148, 213, 260 and 261), and `.claude/skills/verify/model-routing-pack.ts`
  (`unsized`, `routedAs`, `size` and the table's pick through `neo.model.rank`, lines 100-120). The
  Wire PR rewrites them to check the judge's
  pick and `judgeTokens`, with a stub judge.

The estimate, plan and follow-up fields stay on todos, because other code reads them. The
`modelTiers` setting stays as a label the judge reads, not a rule.

## Final standard

Tokens per finished todo fall. Before is every todo first started automatically (routing
record `automatic: true`) and created in the 14 days before the Wire PR merges. After is the same
for the 14 days after it merges. Both groups leave out any todo with a worker on an adapter that
`usage.query` lists as `unavailable` (`packages/daemon/src/lib/usage/query.ts:104`), since its
usage is unknown, not zero. For each group, seven days after its window closes, add the workers'
tokens (`usage.query` with `groupBy: "attribution"`, its `todo:<id>` groups) and, for after, each
todo's `judgeTokens`. Divide by the number of its todos in state `done`. The change meets the
standard when after is lower than before. Failed todos and harder restarts add tokens without
adding a finished todo, so a judge that picks too weak a line fails the standard as surely as one
that picks too strong a line. A judge call that fails refuses the start before any record exists,
so its tokens are left out; the count of `model_judge_failed` refusals in the after window is
reported beside the result.

## Delivery

1. Rule wording. The `pack.preferences.ask` prompt describes `only` and `never` and lists the work
   kinds. It depends on nothing below, so the limit can be set at once. Estimate: 1 file, 2 lines,
   20 test lines.
2. Setting. The `judgeModel` field and its "Judge model" row on Settings → Models. Nothing reads
   it yet. Estimate: 2 files, 60 lines, 70 test lines.
3. Build. The judge module: the four-step model lookup, prompt, numbered list and reply check,
   and `runOneShotModel` returning the reply's usage. It is tested and exported, but nothing calls
   it yet. Estimate: 4 files, 155 lines, 190 test lines.
4. Wire. `rankStart` and the harder restart call the judge in place of `chooseLines`. The pick
   leads the ranking with its reason, the record gets `judgeTokens`, and a failure refuses the
   start. `neo.model.rank` stops sizing and its prompt sentence goes. The two daemon strings and
   both verify scripts' size checks change with it. From this PR the table no longer decides.
   A test checks that an `only` rule keeps every effort pair of a model out of the judge's list.
   Estimate: 9 files, 110 lines, 240 test lines.
5. Delete. Remove the size code, the record fields, the `neo.model.rank` inputs and the prompt and
   design text listed above. Estimate: 8 files, 15 added and about 200 removed, 120 test lines
   removed.
