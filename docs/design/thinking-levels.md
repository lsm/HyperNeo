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
- `rpc-handlers/settings-handlers.ts:86` accepts `settings.global.update` as an unchecked `Partial<GlobalSettings>`. No thinking value is validated, which is how `medium` got saved.
- Validated as levels: `neo/operations.ts:227,233` (`z.enum(THINKING_LEVELS)`), `agents/field-validation.ts:3`, `workflows/workflow-record-schemas.ts:67,77,191` (model pool entries, node agents and template snapshots), and the `thinking_level` columns of `space_agents`, `space_agent_templates` and `space_long_horizon_agents`.
- Model pools hold a level per entry in the `model_pool` JSON of `space_agents`, `space_agent_templates` and `space_long_horizon_agents`, and in workflow node `modelPool`.
- Pinned runs keep their workflow, including `templateSnapshots` (`workflows/run-template-snapshot.ts:22`), in `space_workflow_definition_versions.payload`. The row is keyed by a SHA-256 of the payload (`workflows/definition-version.ts:38`), and `getWorkflowForRun` refuses a payload whose hash no longer matches (`space-workflow-repository.ts:235`).
- Free strings: `neo/model-preference.ts:25` (normalized at `:58`), `drivers/types.ts:85,87` (`effort`, `thinkingLevel`), `goals/session-goal-operations.ts:89` (planner effort), `neo/packs/coding/assignments.ts:26` and `stage-preferences.ts:14` (stage effort).
- The `session.thinking.set` and `session.thinking.get` RPCs (`rpc-handlers/session-handlers.ts:844,860`) normalize, so an unknown value becomes `off`.

Conversions. Each one is a separate private table or rule:

- `normalizeThinkingLevel` (`types.ts:189`) turns `auto` and anything unknown into `off`. It is called 19 times, including `query-options-builder.ts:934`, `providers/shared/session-thinking.ts:6`, `neo/model-preference.ts:58,91,102,107,117` and web `ModelsSettings.tsx:1137`, `NeoPreferences.tsx:60`, `TemplateModelFields.tsx:46`, `serialization.ts:61,261,273` and `NodeConfigPanel.tsx:46`.
- `resolveHyperneoThinking` (`drivers/start-configuration.ts:21`) maps a level or label to a level, and an unknown value to `undefined`. It is used at `hyperneo-adapter.ts:761`, `work-reconfigure.ts:69`, `family-operations/drivers.ts:234`, `goal-round-start.ts:25` and `runtime-settings-operations.ts:170`. `goal-round-start.ts` and `drivers.ts:234` drop an unknown effort without refusing it.
- Level back to effort uses the label: `hyperneo-adapter.ts:764`, `work-reconfigure.ts:129`, `family-operations/drivers.ts:396` and `model-routing/pack.ts:135`. It reports `extra high` and `ultra`, which are not provider efforts.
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

Put it in one pure module, `packages/shared/src/thinking.ts`, and delete every other table. Every question about thinking, from parsing and labels to budgets, support and native names, is answered there and nowhere else:

- `parseThinking(value: unknown): Thinking | undefined` trims and lowercases, then accepts canonical names and, until the last slice, the legacy aliases (`think8k`..`think64k` and `extra high`, mapped as in the migration below). Unknown input returns `undefined`, and every caller refuses with `unsupported_thinking`. Nothing becomes `off` silently.
- `thinkingBudget(t)` returns tokens: `off` is none, `low` 8000, `medium` 16000, `high` 24000, `xhigh` 31999, `max` 48000 and `ultra` 63999. These are today's `THINKING_LEVEL_TOKENS` (`types.ts:155`), so no budget changes.
- `supportedThinking(target)` is the one capability source. `target` names the provider, harness and model, plus the list the app published at runtime when there is one (the Codex catalog, the SDK's `supportedEffortLevels`, Copilot's `listModels`). Callers fetch that list but never filter, extend or replace it. The fixed rules that live in callers today move in here: the Chat bridge's `low`..`high`, the Responses bridge's `xhigh` allow-list (`MODELS_SUPPORTING_XHIGH_REASONING`, which also leaves `xhigh` on when no model is named), OXAP Codex never offering `ultra` (`session-engine.ts:219`), and Copilot's `low`..`xhigh`. Pickers, `oxapThinkingOptions` and the `ModelsSettings.tsx:1072` filter read the same function.
- `thinkingForBudget(tokens)` is the single reverse map for the OpenAI bridges.
- `fitThinking(t, supported)` returns the highest supported value at or below `t`, else the lowest supported value, as `fitReasoningEffort` does today (`anthropic-copilot/reasoning-effort.ts:27-28`). It returns `undefined` only when `supported` is absent or empty, and the caller then sends no effort, as Copilot does today when `listModels` fails (`reasoning-effort.ts:53`, `server.ts:383-385`). It never refuses. It replaces `effortForThinkingLevel` and `fitReasoningEffort`. Its `supported` argument always comes from `supportedThinking`.
- `toNative(t, target)` gives `t` when `supportedThinking(target)` contains it. Otherwise it gives the `fitThinking` result over that list. For `off` it gives the first published value from `none`, `minimal` and `low`. It replaces `codexEfforts`, `LEVEL_EFFORTS` and the custom-endpoint off map. OXAP Codex keeps its wire rewrite: a `none` from `toNative` is sent as `off`, as today.
- `THINKING_LABELS` covers display text only. Labels are never parsed.

The rules:

- Store a `Thinking` in every saved field. Keep the field names (`thinkingLevel` in config, `effort` in targets) so no RPC shape changes. Only the value set changes.
- Validate at the edge with `parseThinking`, so the edges accept both what the current UI writes and the new names. That covers `settings.global.update` for `thinkingLevel`, `fallbackModels` and `desktopControlModels`, plus the todo target, goal planner, stage preference and `neo/model-preference.ts`.
- External adapters call `toNative` with their target. With no published list they pass the canonical name through, as they do today. Codex `minimal` is the only native name left unreachable; nothing today needs it.
- The bridges call `fitThinking(thinkingForBudget(tokens), supportedThinking(target))`. The rules moved into `supportedThinking` are the ones they use today, so requests see the same effort as today.
- Provenance is not part of this change. It records the effort that actually ran, in the runtime's native name, so the stage-facts regex and `actual_effort` stay as they are.
- Prompts say "thinking: off, low, medium, high, xhigh, max or ultra" once, in `neo.todo.add.md` and `work.reconfigure.md`.

## Migrating saved values

One rewrite migration maps the old names: `think8k` to `low`, `think16k` to `medium`, `think24k` to `high`, `think32k` to `xhigh`, `think48k` to `max` and `think64k` to `ultra`. It also turns the label `extra high` into `xhigh`; the label `ultra` is already canonical. Any other value, including `auto`, is removed so the setting falls back to the inherited default.

The migration updates these places:

- `thinking_level` in `space_agents`, `space_agent_templates` and `space_long_horizon_agents`.
- `$.thinkingLevel` in `sessions.config`.
- In `global_settings`: `thinkingLevel`, `fallbackModels[*]`, `desktopControlModels[*]`, and the Neo preference entries and their fallbacks.
- The `thinkingLevel` fields in workflow node JSON and each `modelPool[*].thinkingLevel`, in workflow nodes and in the `model_pool` column of `space_agents`, `space_agent_templates` and `space_long_horizon_agents`.
- Pinned definition versions, including `templateSnapshots`. The payload is never edited in place, because its hash is its identity. The migration follows m239: verify the old hash, rewrite a copy, append it with `computeDefinitionVersion` as a `backfill` version, and repoint the run's `definition_version`. A payload that fails verification is left alone; `parseThinking` still reads its legacy names until the alias list is deleted.

Behavior changes:

- `think64k` (labelled Ultra) becomes `ultra`. Budget models still get 63999 tokens. Claude effort models fit it to `max`, as `THINKING_LEVEL_EFFORT` does today. Codex routes whose model publishes `ultra` receive `ultra`; OXAP Codex still never offers it.
- Rows saved with `medium`, which ran at `off`, start running at `medium`.
- None for Copilot: the step-up and the no-effort fallback above are kept, so an unknown or empty support list still sends no effort instead of refusing.

This rewrite is data-handling code, which a standing rule normally excludes. It is kept because removing the old names would otherwise break reads on unconverted databases. The human chose the same trade-off for a removed todo state. The other option is for the human to fix the rows by hand.

## Slices

Readers learn both vocabularies before any edge accepts a new name, so each slice works when merged alone.

1. Build: add the `thinking.ts` module, with legacy aliases, and its tests. Nothing calls it yet.
2. Wire the readers: every caller of `normalizeThinkingLevel` and `resolveHyperneoThinking`, plus the query builder, bridges, Copilot, OXAP Codex and custom endpoints, read through `parseThinking`, then `thinkingBudget`, `fitThinking` and `toNative`. Both names produce the same request as today. Edges are unchanged.
3. Wire the edges: every write path (settings, targets, goals, preferences, Space agents, agent templates, workflow schemas and model pools) validates with `parseThinking`, and HyperNeo start and reconfigure use it. Old and new names are both accepted; unknown values are refused. Each edge stores the canonical result, never the name it received, so no legacy value is written after this slice. Readers already understand both, so stored types widen to accept both until slice 4.
4. Run the migration and switch stored types, workflow schemas and web pickers to `THINKING`.
5. Delete the legacy aliases, `THINKING_LEVELS`, `normalizeThinkingLevel`, `resolveHyperneoThinking`, `codexEfforts`, `LEVEL_EFFORTS` and the label parsing. Only then do the edges reject old names.
