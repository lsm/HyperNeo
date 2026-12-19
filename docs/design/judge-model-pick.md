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
   builds the candidates as today, one per catalog model of the target's harness, at every
   effort that model publishes and the saved rules allow (`boundedEffort`). A saved route line
   that names an effort is offered at that effort only, so the owner's saved pair still wins, as
   today (`pack.ts:632-648`). For a local `codex-desktop` target, `modelTiers` entries outside the
   catalog stay candidates once the adapter check accepts them, as today (`size.ts:79-88`,
   `pack.ts:394-404`). `rankLines` filters and orders them as today: holds, line rules, sign-in,
   driver health and usage room. Only `ranked` lines are eligible; `skipped` lines never reach the
   judge. A saved route keeps its order: the judge sees only the eligible lines at the same route
   position as the first ranked line (`rank.ts:265-290`). With no saved route every line has the
   same position, so the judge sees them all. With one, it chooses only among lines the owner
   ranked equal, and never puts a lower route line ahead of a higher one that can run.
2. Judge. One call to a cheap model with the task and the eligible lines as a numbered list. It
   returns `{ "line": <number>, "effort": "<level>", "reason": "<one sentence>" }`.
3. Check. The pick must be one of the numbered lines, and the effort one that line allows. Any
   other reply counts as a failure (below). The judge can never add a line, model or effort.
4. Start. The picked line becomes the start target, and the pick and its reason go into the
   todo's routing record.

Explicit choices still win. When Neo or the human names a model or an effort, `rankStart` keeps
today's pinned path (`pack.ts:386-393`), and the judge does not run. When provider, model and
effort are all named, `neo.todo.add` skips `rankStart` entirely, as today
(`packages/daemon/src/lib/neo/todo-add-operation.ts:292-298`). Desktop-control todos stay outside
routing ([desktop worker model choice](desktop-worker-model-choice.md)).

### Which model judges, with any providers

The judge uses the lookup the limit-error classifier already uses
(`packages/daemon/src/lib/agent/limit-error-llm-classifier.ts:249-265`). It takes the first
available provider with a cheap model, where cheap means the provider's own title-generation model,
else its `haiku` tier (`getCheapTierModel`, `packages/daemon/src/lib/provider-service.ts:286`). It
runs through `runOneShotModel` (`packages/daemon/src/lib/agent/one-shot-model.ts:134`) with no
tools and thinking off. So an Anthropic account judges with its Haiku model, and an OpenAI bridge
or a custom endpoint with whatever cheap model that provider maps. No model name is hard-coded,
and no new setting is added. With no such provider, every start takes the failure path.

### What the judge sees

- The todo: work kind, title, instruction (the first 4,000 characters), done-when, the estimate
  and the `plan` and `producesFollowUp` flags as plain facts, and the repository.
- After a harder report, the line that was not enough and the worker's report. This replaces the
  "one size higher" rule (`size.ts:34-35`, `todo-runner.ts:1018-1019`).
- Each eligible line: harness, provider, model, its tier label when known (catalog `tier` or
  the owner's `modelTiers` setting), the efforts it allows, and the usage reason `rankLines`
  already writes.

The prompt is one file in `packages/prompts`. It states the trade-off: the cheapest line and lowest
effort that will finish the work well, more when the work is ambiguous or high-stakes.

### Failure, timeout, cost and latency

- Failure. No cheap provider, an error, a 10-second timeout, or an invalid pick: the start uses the
  first eligible line at medium effort, fitted to the efforts it allows. This is what an
  untiered provider gets today. After a harder report, the fallback also picks only from the
  eligible lines, in this order: the previous line one effort level higher; else the first
  eligible line on a stronger tier than the previous one; else the first eligible line at the
  highest effort it allows. So a held or excluded previous line is never restarted, and harder work
  restarts lower only when nothing stronger can run. When no line is eligible at all, the start is
  refused with `identity_required` as today (`pack.ts:696-699`). The record says
  `by: "fallback"` and why. A start is never refused because the judge failed.
- Cost. About 2,000 input and 150 output tokens on the cheap model per automatic start. It is
  billed to that provider's account like the limit-error classifier's calls.
- Latency. One one-shot call per automatic start, capped at 10 seconds. Named targets and
  desktop-control todos add nothing.

### Where the reason shows

- The record. `routingRecord` (`packages/shared/src/usage-routing/record.ts:24`) stores
  `pick: { by: "judge" | "fallback" | "named", reason, judge: "<provider/model>", ms }` in place of
  `size`, `rule` and `table`. The other fields stay.
- The todo row. The worker line in the todo list (`packages/web/src/neo/NeoAskTodos.tsx:411-417`)
  shows the picked model and effort. Its tooltip and the expanded details show the reason. A
  fallback shows its cause.

## What is removed

- `taskSize`, `table`, `sizeEffort`, `proposeLine`, `proposalsFor`, `sizeLine` and `chooseLines` in
  `size.ts`, and the `Task` size fields on `Choice`.
- `sizeRanking`'s sizing branch in `pack.ts` and `harderFrom` sizing in `rankStart`.
- The `estimate`, `plan` and `producesFollowUp` inputs of `neo.model.rank`. It keeps ranking
  lines, and the result loses `size` and `rule`.
- The text that says the daemon sizes work: `neo.todo.add.md:10-11`, `neo.model.rank.md:4`, the
  harder note added to automatic starts (`todo-runner.ts:757`, "moves up one size") and the
  harder refusal (`packages/daemon/src/storage/repositories/neo-worker-report-write.ts:69`,
  "automatically sized todo"). The Wire PR rewords the two daemon strings, since harder reports
  keep working; the Delete PR rewords the prompts.
- Sections 2 and 3 of [usage routing](usage-routing.md) that describe sizing get a pointer to
  this page.

The estimate, plan and follow-up fields stay on todos; other code reads them. The `modelTiers`
setting stays as a label the judge reads, not a rule.

## Final standard

Over the first 100 automatic starts after the wiring merges:

- at least 95 carry `by: "judge"`;
- no simple operation like the release example starts on the strong tier at high effort;
- the share that later report harder work or fail is no higher than for the 100 automatic starts
  before it.

These are read from `named.routing` and the todo states.

## Delivery

1. Build. The judge module: prompt, menu text, reply check, provider lookup shared with the
   limit-error classifier. It is tested and exported, but nothing calls it yet.
   Estimate: 4 files, 140 lines, 160 test lines.
2. Wire. `rankStart` and the harder restart call the judge in place of `chooseLines`, the record
   gets `pick`, the harder fallback and the two daemon strings change, and the todo row shows the
   reason. From this PR the table no longer decides.
   Estimate: 7 files, 140 lines, 160 test lines.
3. Delete. Remove the size code, the `neo.model.rank` inputs and the prompt and design text listed
   above. Estimate: 8 files, 15 added and about 190 removed, 120 test lines removed.
