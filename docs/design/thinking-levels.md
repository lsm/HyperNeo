# One vocabulary for thinking strength

Status: proposed. Investigation base: `523a742a8c23e1f1948928e40854fefbd9ff3a72`
(`origin/dev`, 2026-12-04). This page changes no runtime behavior.

## Problem

HyperNeo has two ways to say how hard a model thinks, plus several private tables
that convert between them. A value that is valid in one place is silently read as
`off` in another.

- Sessions, settings and Space agents store a **ThinkingLevel**: `off`, `think8k`,
  `think16k`, `think24k`, `think32k`, `think48k`, `think64k`.
- Todo targets, work starts, goals, routing and provenance carry an **effort**
  string. HyperNeo accepts a level or its label (`low`, `medium`, `high`,
  `extra high`, `max`, `ultra`). Other adapters pass it to their own app.
- Providers expose a third set, **ThinkingEffort**: `low`, `medium`, `high`,
  `xhigh`, `max`.

`scripts/thinking-levels-probe.ts` (in `packages/daemon`) runs the real
converters. On the base commit it prints:

| input | `normalizeThinkingLevel` | `resolveHyperneoThinking` | bridge thinking |
| --- | --- | --- | --- |
| `medium` | `off` | `think16k` | disabled |
| `high` | `off` | `think24k` | disabled |
| `xhigh` | `off` | none, so refused | disabled |
| `extra high` | `off` | `think32k` | disabled |
| `think16k` | `think16k` | `think16k` | 16000 tokens |

So `effort: medium` starts a HyperNeo worker at 16k. But the same `medium` saved
into `desktopControlModels[].thinkingLevel` runs with thinking off. `xhigh` is a
provider effort that the HyperNeo effort parser refuses.

## Inventory

Types and value sets:

- `packages/shared/src/types.ts:143` sets `THINKING_LEVELS`. `:155` maps levels to tokens (`think32k` is 31999 and `think64k` is 63999). `:165` gives the labels Off/Low/Medium/High/Extra High/Max/Ultra. `:175` sets `PROVIDER_THINKING_MODES` to off, on or granular.
- `types.ts:195` defines `ThinkingEffort`. `:205` maps levels to efforts, with both `think48k` and `think64k` mapping to `max`.
- `packages/shared/src/models.ts:22-23` declares `codexReasoning.levels` (native strings) and `effortLevels`. `provider/types.ts:167,171` declare `getModelEffortLevels` and `getModelDefaultEffort`.
- `packages/shared/src/types/sdk-config.ts:3` defines the SDK `ThinkingConfig`: adaptive, enabled with a budget, or disabled.
- `packages/shared/src/types/custom-endpoint.ts:7` defines `ThinkingOffEffort` (`none`, `minimal`, `low`) and the `namedEffort` capability.

Stored settings and RPC fields:

- `types/settings.ts:77-81` defines `FallbackModelEntry.thinkingLevel`, used by `fallbackModels` and `desktopControlModels` (`:239`). `GlobalSettings.thinkingLevel` and `SessionConfig.thinkingLevel` (`types.ts:251`) are the other saved levels.
- `rpc-handlers/settings-handlers.ts:86` accepts `settings.global.update` as an unchecked `Partial<GlobalSettings>`. No thinking value is validated, which is how `medium` got saved. After the base, #12358 (`d6ef23c7ec`) added `desktopThinkingLevelRefusal` (`session/desktop-thinking-level.ts` on `dev`), which now refuses unknown `desktopControlModels[].thinkingLevel` values in `settings.global.update` and warns about stored ones in `desktop-model-chain.ts`; other fields are still unchecked.
- Validated as levels: `neo/operations.ts:227,233` (`z.enum(THINKING_LEVELS)`), `agents/field-validation.ts:3`, `workflows/workflow-record-schemas.ts:67,77,191` (model pool entries, node agents and template snapshots), and the `thinking_level` columns of `space_agents`, `space_agent_templates` and `space_long_horizon_agents`.
- Model pools hold a level per entry in the `model_pool` JSON of `space_agents`, `space_agent_templates` and `space_long_horizon_agents`, and in workflow node `modelPool`.
- Pinned runs keep their workflow, including `templateSnapshots` (`workflows/run-template-snapshot.ts:22`), in `space_workflow_definition_versions.payload`. The row is keyed by a SHA-256 of the payload (`workflows/definition-version.ts:38`), and `getWorkflowForRun` refuses a payload whose hash no longer matches (`space-workflow-repository.ts:235`).
- Free strings: `neo/model-preference.ts:25` (normalized at `:58`), `drivers/types.ts:85,87` (`effort`, `thinkingLevel`), `goals/session-goal-operations.ts:89` (planner effort), `neo/packs/coding/assignments.ts:26` and `stage-preferences.ts:14` (stage effort).
- The `session.thinking.set` and `session.thinking.get` RPCs (`rpc-handlers/session-handlers.ts:830,852`) normalize, so an unknown value becomes `off`.

Conversions. Each one is a separate private table or rule:

- `normalizeThinkingLevel` (`types.ts:189`) turns `auto` and anything unknown into `off`. It is called 19 times, including `query-options-builder.ts:934`, `providers/shared/session-thinking.ts:6`, `neo/model-preference.ts:58,91,102,107,117` and web `ModelsSettings.tsx:1137`, `NeoPreferences.tsx:60`, `TemplateModelFields.tsx:46`, `serialization.ts:61,261,273` and `NodeConfigPanel.tsx:46`.
- `resolveHyperneoThinking` (`drivers/start-configuration.ts:21`) maps a level or label to a level, and an unknown value to `undefined`. It is used at `hyperneo-adapter.ts:761`, `work-reconfigure.ts:69`, `family-operations/drivers.ts:234`, `goal-round-start.ts:25` and `runtime-settings-operations.ts:170`. `goal-round-start.ts` and `drivers.ts:234` drop an unknown effort without refusing it.
- Level back to effort uses the label: `hyperneo-adapter.ts:764`, `work-reconfigure.ts:129`, `family-operations/drivers.ts:397` and `model-routing/pack.ts:135`. It reports `extra high` and `ultra`, which are not provider efforts.
- `effortForThinkingLevel` (`types.ts:215`) and `offEffort` (`agent/query-options-builder.ts:333`) step down to the highest effort the model supports. `query-options-builder.ts:849-855` decides between adaptive and an effort. `:775` builds a budget, and Kimi K2 forces 16k at `:879`.
- `liveThinkingUpdate` (`query-options-builder.ts:342`) converts to tokens, falling back to 8k.
- `codexEfforts` (`types/oxap-harnesses.ts:183`) is a second level-to-effort table. It maps `off` to `none` and has no `think64k`. `oxapCodexReasoning` (`:201`) sends that `none` as `off`, and `updateOxapReasoning` (`oxap/oxap-query-hub.ts:107`) requires the hub to echo the exact value, and `agent/session-engine.ts:209` refuses `ultra`.
- Copilot uses `LEVEL_EFFORTS` (`anthropic-copilot/reasoning-effort.ts:7`), which maps `off` to `low`, so thinking can never be off. An unknown value is dropped.
- Custom endpoints (`custom-endpoint-provider.ts:299,312`) offer `low`, `medium` and `high` for named-effort models. An unknown level sends no thinking config at all.
- Token budgets are mapped back to efforts in `openai-chat-bridge/server.ts:321` (adaptive becomes `medium`; over 16k becomes `high`, never `xhigh`) and `openai-responses-bridge/server.ts:516`, which sends `xhigh` over 24k only for models in `MODELS_SUPPORTING_XHIGH_REASONING` (`:507`). Neither bridge receives the model's `effortLevels`; these two rules are their only capability source.
- External adapters pass the effort through unchanged: `claude-code-background.ts:88` (`--effort`), `codex-desktop-adapter.ts:1569` (`model_reasoning_effort`), `copilot-worker.ts:259`, and the ACP `thought_level` option in `cursor-configuration.ts:18` and `antigravity-configuration.ts:18`. Each matches against the native list its app publishes.
- Provenance accepts `none|off|minimal|low|medium|high|extra high|xhigh|max|ultra` (`neo/packs/coding/stage-facts.ts:152`) and asks for the recorded `actual_effort` (`:184`), which is what the runtime ran, in its native name.

Web: every picker lists `THINKING_OPTIONS` (`ModelPicker.tsx`, `NeoModelMenu.tsx`, `ModelPoolEditor.tsx`, `TemplateModelFields.tsx`, `NodeConfigPanel.tsx`). `ModelsSettings.tsx:1072` filters the options by `THINKING_LEVEL_EFFORT`. The web UI only ever writes valid levels.

Prompts: `neo.todo.add.md:8-9` says a target needs an effort but not which values. `work.reconfigure.md` says "thinking level". `neo.preferences.set.md` says "thinking level". `worker-provenance-exact-id.md` says "thinking effort".

## Proposal

Use one vocabulary everywhere: the effort names apps already use.

```ts
export const THINKING = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type Thinking = (typeof THINKING)[number];
```

`ultra` is a real effort today. Codex CLI 0.171.0 (`codex debug models`) publishes `low`, `medium`, `high`, `xhigh`, `max` and `ultra` for `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-5.6-sol` and `gpt-5.6-terra`, and stops at `max` for `gpt-6-luna`, `gpt-5.6-luna`, `gpt-reserve` and `codex-auto-review`. Claude Code does not: `claude --help` for 2.1.336 lists `--effort` as `low, medium, high, xhigh, max`, the vendored SDK typings allow the same five (`packages/shared/src/sdk/sdk.d.ts`), and the binary's `ultra` is a separate flag stored beside `effort`, not an effort value. So `ultra` is canonical, and a Claude model fits it down to `max`.

Put it in one pure module, `packages/shared/src/thinking.ts`, and delete every other table. Every question about thinking, from parsing and labels to budgets, support, fitting and native names, is answered there and nowhere else. Callers choose a named policy; they never carry their own table or fitting loop.

- `parseThinking(value: unknown): Thinking | undefined` trims, lowercases and collapses inner whitespace, as `resolveHyperneoThinking` does today (`drivers/start-configuration.ts:20`, so `extra  high` still parses), then accepts canonical names and, until slice 5, the legacy aliases `think8k`..`think64k` and `extra high`. Unknown input, including `auto`, returns `undefined`, and edges refuse it with `unsupported_thinking`, so the HyperNeo worker still refuses `auto` as `resolveHyperneoThinking` does today. Readers of stored `thinkingLevel` values keep today's reading of `auto` and unknown strings (`off`) until the migration has rewritten every such value, after which none remain.
- `decodeLegacyThinking(value, kind)` uses the same normalization, so `THINK32K` and `extra  high` decode as they resolve today. It accepts canonical names and the legacy aliases. For `kind: 'level'` it also reads `auto` as `off`, as the level readers and the Space import schema do today (`packages/space/src/export-format.ts:77-80`); for `kind: 'effort'` it leaves `auto` undecoded. It is never deleted, because Space export bundles v1–v7 (`export-format.ts:221`) carry legacy levels and `auto`, and the importer must keep reading them. Until slice 5, `parseThinking(v)` is `decodeLegacyThinking(v, 'effort')`; after it, canonical names only.
- `thinkingBudget(t)` returns tokens: `off` is none, `low` 8000, `medium` 16000, `high` 24000, `xhigh` 31999, `max` 48000 and `ultra` 63999. These are today's `THINKING_LEVEL_TOKENS` (`types.ts:155`), and the legacy aliases map one to one (`think48k` to `max`, `think64k` to `ultra`), so slice 2 changes no budget.
- `thinkingForBudget(tokens)` maps a positive, finite budget to a name with today's bridge thresholds. Anything else returns `undefined`.
- `supportedThinking(target)` is the one capability source. `target` names the provider, harness and model, plus the list the app published at runtime when there is one (the Codex catalog, the SDK's `supportedEffortLevels`, Copilot's `listModels`, an ACP option list). Callers fetch that list but never filter, extend or replace it. The fixed rules that live in callers today move in here: the Chat bridge's `low`..`high`, the Responses bridge's `xhigh` allow-list (`MODELS_SUPPORTING_XHIGH_REASONING`, which also leaves `xhigh` on when no model is named), OXAP Codex never offering `ultra` (`session-engine.ts:219`), and Copilot's `low`..`xhigh`. Pickers, `oxapThinkingOptions`, the `ModelsSettings.tsx:1072` filter and the rank in `ThinkingLevelIcon.tsx:4` read the same function and `THINKING`.
- `fitThinking(t, supported, policy)` holds the three fitting policies in use today, each named for what it does:
  - `down`: the highest supported value at or below `t`, else `undefined`. This is `effortForThinkingLevel` (`types.ts:215`). The SDK query builder (`query-options-builder.ts:849-855`) keeps its own fallback: no effort means the budget path, as today.
  - `up`: as `down`, else the lowest supported value. An absent or empty list returns `undefined` and the caller sends no effort. This is `fitReasoningEffort` and the `listModels` failure path (`anthropic-copilot/reasoning-effort.ts:25-28,53`). Copilot uses it.
  - `exact`: `t` if supported, else `undefined`, and the caller refuses as today. OXAP Codex uses it.
- `toNative(t, target)` gives the wire value for a canonical value on the targets HyperNeo runs itself. It replaces `codexEfforts`, `LEVEL_EFFORTS` and the custom-endpoint off map. Each target keeps today's rule, now written once in the module:
  - OXAP Codex: `exact`. `off` is offered only when the catalog publishes `none`, and is sent as `off` on the wire (`oxap-harnesses.ts:183-209`, `session-engine.ts:209-224`). There is no `minimal` or `low` fallback. Reopening a saved session (`savedOxapCodexReasoning`, `session-engine.ts:197-205` on `dev`, also used by reasoning recovery) keeps its own rule: with a published catalog, a value it does not offer is omitted; with no catalog, any value except `off` and `ultra` is sent as is, as `think16k` sends `medium` today; `off` still needs a published `none`, and `ultra` is omitted as `think64k` is today.
  - Copilot: `up`, with `off` sent as `low` (`reasoning-effort.ts:8`).
  - Custom endpoints: `off` sends the endpoint's configured `thinkingOffEffort`, as today.
- `THINKING_LABELS` covers display text only. Labels are never parsed.

Native drivers keep their start and send contracts:

- A work start's `effort` for Codex Desktop, Claude background, Copilot Desktop and ACP stays a native string. Codex Desktop still matches it uniquely against the catalog and refuses otherwise (`drivers/start-configuration.ts:55-64`), so native-only values such as `minimal` or `none` keep working where the model publishes them. ACP still refuses unpublished values. Claude background still passes a native string straight through (`claude-code-background.ts:88`), so a direct native request such as `ultracode` is untouched.
- Which values are canonical is decided by the target, not the string. `thinkingLevel` fields and the `effort` of a target HyperNeo runs itself (the `hyperneo` adapter, whose model may be SDK, OXAP Codex, Copilot or a bridge) hold canonical values. The `effort` of a native-driver target (Codex Desktop, Claude background, Copilot Desktop, ACP) holds that app's native string. HyperNeo never translates it: it is stored, started, compared and recorded exactly as today. A literal `off` for Codex Desktop is still refused on a catalog without `off`, and a Claude background `ultra` still reaches the CLI as `ultra`.
- Reuse and receipts are unchanged for native drivers. `work.send` (`work-operations.ts:974-989` on dev) compares the requested native string with the recorded one through the driver's own `confirm`, as today. For HyperNeo targets both sides are canonical. Receipts keep the wire value each runtime confirmed. The HyperNeo worker receipt (`family-operations/drivers.ts:396`) reports its configured canonical name instead of a label. That is configuration, not observed runtime, and the audit says so.
- Provenance is not part of this change. It records the effort that actually ran, in the runtime's native name, so the stage-facts regex and `actual_effort` stay as they are.

Bridges keep their request semantics. Only the positive-budget thresholds move to `thinkingForBudget` and `supportedThinking`. These cases stay explicit in each bridge, as today:

- Chat (`openai-chat-bridge/server.ts:305-334`): disabled or absent thinking sends the per-model `thinkingOffEffort` override, else the known-model table, else nothing. Adaptive sends `medium`. An invalid budget sends nothing.
- Responses (`openai-responses-bridge/server.ts:516-527`): disabled sends `low` for `-codex` models and `none` for others. Absent or adaptive thinking sends nothing. Enabled thinking with a budget that `thinkingForBudget` rejects keeps today's wire request: the bridge runs today's coercing `<=` comparisons on the raw value (`server.ts:520-526`) unchanged, so `0`, `null`, `false` and `"0"` still send `low` and `"16000"` still sends `medium`.
- Custom Anthropic named-effort endpoints still clear an enabled budget override (`anthropic-messages-bridge/server.ts:327`) so the SDK request carries the named effort.

The rules:

- Store a `Thinking` in every HyperNeo saved field. Keep the field names (`thinkingLevel` in config, `effort` in targets) so no RPC shape changes. Only the value set changes.
- Validate at the edge with `parseThinking`. That covers `settings.global.update` for `thinkingLevel`, `fallbackModels` and `desktopControlModels`, plus the todo target, goal planner and `neo/model-preference.ts`. Fields that carry a native driver effort accept the driver's native string as described above.
- Repo stage preferences (`write.effort`, `review.effort`, `verify.effort`) stay free strings with the empty default, because one stored value is scored against HyperNeo and native-driver candidates in the same list and carries no adapter (`stage-preferences.ts:31-55`). They are neither validated nor migrated. One rule, `sameEffort(a, b, adapter)`, decides every effort comparison in the coding pack: for the `hyperneo` adapter it decodes both sides with `decodeLegacyThinking(v, 'effort')` and compares the results, so `think32k`, `extra high` and `xhigh` all match each other before and after the cutover; for a native driver it compares the raw strings, as today. It is used by candidate scoring (`stage-preferences.ts:116-120`), the fallback explanation (`:151-171`), and the previous-reviewer check (`assign-operation.ts:188`), which compares a saved `neo_todo_roles.effort` receipt. The write-stage default (`coding/session-target.ts:24-40`) forwards `decodeLegacyThinking(preference, 'effort')` to the adapter resolver for `hyperneo` and the raw string otherwise. An empty preference stays empty and scores zero, as today.
- Prompts say "thinking: off, low, medium, high, xhigh, max or ultra" once, in `neo.todo.add.md` and `work.reconfigure.md`.

## Migrating saved values

One rewrite migration maps the legacy names with `decodeLegacyThinking`, so case and spacing variants such as `THINK32K` or `extra  high`, which today's schemas store (`drivers/start-configuration.ts:5-26`, `goals/session-goal-operations.ts:89`), decode as they resolve today: `think8k` to `low`, `think16k` to `medium`, `think24k` to `high`, `think32k` to `xhigh`, `think48k` to `max`, `think64k` to `ultra`, `extra high` to `xhigh`, plus `auto` to `off` in thinking-level fields only (`kind: 'level'`). It rewrites a target `effort` only when the target uses the `hyperneo` adapter; native-driver targets keep their stored string, as above. Every other value is per field:

- Explicit `off` stays `off`. Missing and `null` stay as they are and keep inheriting.
- A thinking-level field (`thinkingLevel`, `thinking_level`, model pool entries) holding any other unknown string becomes `off`, which is how it runs today.
- An effort field (todo target, goal sink target, goal planner) keeps `auto` and any other string. A HyperNeo target with `auto` is still refused at start, and a planner with `auto` still sends no thinking override and inherits (`goals/goal-round-start.ts:25-35`), as today; `parseThinking` returns `undefined` for both before and after slice 5. A native-driver effort still refuses or passes as today.

The migration updates these places:

- `thinking_level` in `space_agents`, `space_agent_templates` and `space_long_horizon_agents`.
- `$.thinkingLevel` in `sessions.config` and `$.pendingModelSwitch.thinkingLevel` in `sessions.metadata` (`agent/agent-session.ts:2001`).
- In `global_settings`: `thinkingLevel`, `fallbackModels[*]`, `desktopControlModels[*]`, and the Neo preference entries and their fallbacks.
- In `neo_goals`, two JSON columns that the repository parses separately (`session-goal-repository.ts:48-49`): `$.effort` in `planner` and `$.settings.target.effort` in `sink`. m550 filled both from session `thinkingLevel` (`m550-legacy-goal-rounds.ts:67-78`), and the goal sink forwards the second to todo creation. Also `$.effort` in `neo_todo_sessions.target`. Stage preferences in `neo_pack_preferences` are not rewritten; see the scoring rule above.
- The `thinkingLevel` fields in workflow node JSON and each `modelPool[*].thinkingLevel`, in workflow nodes and in the `model_pool` column of `space_agents`, `space_agent_templates` and `space_long_horizon_agents`.
- Pinned definition versions, including `templateSnapshots`. The payload is never edited in place, because its hash is its identity. As m239 does, the migration verifies the old hash, rewrites a copy, appends it with `computeDefinitionVersion` as a `backfill` version and repoints the run's `definition_version` in the same transaction. A payload that fails verification already cannot load (`space-workflow-repository.ts:235`), so it is left untouched.

Behavior changes:

- `think64k` (labelled Ultra) becomes `ultra`. Budget models still get 63999 tokens. Claude effort models fit it to `max` under `down`, as `THINKING_LEVEL_EFFORT` does today. OXAP Codex still never offers it.
- `xhigh` becomes an accepted HyperNeo worker effort; `resolveHyperneoThinking` refuses it today.
- Rows saved with `low`, `medium`, `high`, `xhigh`, `max`, `ultra` or `extra high` in a `thinkingLevel` field, which `normalizeThinkingLevel` reads as `off` today, start running at that level. This lands in slice 2, the first slice whose readers parse canonical names, so an old row and a new slice-3 row mean the same thing from then on. Before then, a desktop entry cannot be saved under these names, because the desktop guard added on `dev` after the base by #12358 (`d6ef23c7ec`, `session/desktop-thinking-level.ts`) refuses it.
- None for Copilot, the bridges or native driver starts.

This rewrite is data-handling code, which a standing rule normally excludes. It is kept because removing the old names would otherwise break reads on unconverted databases. The human chose the same trade-off for a removed todo state. The other option is for the human to fix the rows by hand.

## Slices

Every consumer learns both vocabularies before any edge writes a new name, so each slice works when merged alone.

1. Build: add the `thinking.ts` module, with legacy aliases and `decodeLegacyThinking`, and its tests. Nothing calls it yet.
2. Wire the consumers: every caller of `normalizeThinkingLevel`, `resolveHyperneoThinking` and `effortForThinkingLevel`, the query builder, bridges, Copilot, OXAP Codex and custom endpoints read through the module. Every validator that today uses `z.enum(THINKING_LEVELS)` accepts both vocabularies, including workflow detail output (`workflow-record-schemas.ts:62-77`), the `state.session` event (`operations/client-state-event-schemas.ts:58`), session clone input (`session/clone-operations.ts:29`) and every other RPC and event schema. Web pickers, `ThinkingLevelIcon` and Copilot Desktop accept both. The desktop guard `desktopThinkingLevelRefusal` (`session/desktop-thinking-level.ts`, used by `settings-handlers.ts` and the stored-entry warning in `desktop-model-chain.ts:147`, all on `dev` since #12358) reads through `parseThinking`, so it accepts both vocabularies and still refuses unknown strings. Legacy names produce the same request as today; stored `medium` changes meaning here, as listed under behavior changes. Edges still write what they receive.
3. Wire the edges: every HyperNeo write path (settings, HyperNeo targets, goals, Neo model preferences, Space agents, agent templates, workflow schemas, model pools and Space export) validates with `parseThinking` and stores the canonical result, never the name it received. Native-driver efforts and repo stage preferences keep their raw strings, as above. Space export moves to v8 and writes canonical names; the importer reads v1–v7 through `decodeLegacyThinking(v, 'level')`, which keeps reading `auto` as `off`. No legacy value is written after this slice.
4. Run the migration and switch stored types, workflow schemas and web pickers to `THINKING`.
5. Delete the legacy aliases from `parseThinking`, plus `THINKING_LEVELS`, `normalizeThinkingLevel`, `resolveHyperneoThinking`, `codexEfforts`, `LEVEL_EFFORTS` and the label parsing. `decodeLegacyThinking` stays for the importer. The baseline probe `packages/daemon/scripts/thinking-levels-probe.ts` imports the deleted helpers and is deleted in the same slice. Only then do the edges reject old names.
