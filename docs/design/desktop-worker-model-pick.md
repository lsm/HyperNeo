# Neo picks a desktop worker model from the list

Status: proposed. Base: `origin/dev` `47f8129c48` (2026-12-05). This page changes no runtime behavior.

## Problem

A desktop worker always starts on the first runnable entry of Settings > Models > Desktop Control
Models. `planTodoWorker` (`neo/todo-add-operation.ts`) and `runStartWork`
(`drivers/work-operations.ts`) strip provider, model and effort from a desktop todo's target, and
`session-lifecycle.ts` only consults the list when no model is passed. When one listed model
struggles, Neo cannot say "try the next one". Neo should be able to name a model, but only one that
is already in the list. No choice keeps today's list order. No settings UI changes.

## Where the choice is passed

The existing todo target: `target: {verb:'start', adapter:'hyperneo', model, provider?}` on a todo
with `desktopApps`. Effort stays out and is still stripped: the list entry's `thinkingLevel` decides
it, so one row of the list is one choice. `named.desktopControl` stays unchanged.

## One pure gate, used twice

`desktop/model-pick.ts` exports one pure function:

```ts
pickDesktopListEntry(entries: readonly FallbackModelEntry[], pick: { model: string; provider?: string })
  : { value: FallbackModelEntry[] } | { reason: string }
```

It matches `pick.model` against each entry's model (exact id or the catalog alias resolved by the
caller) and `pick.provider` when given. One match returns the list with that entry moved first and
the rest in list order. No match, or a model on two providers without `provider`, returns
`desktop_model_not_listed: <model> is not in Desktop Control Models. Use one of: <provider/model, ...>`,
so Neo learns the valid picks from the refusal. An empty list refuses the same way.

1. **Todo add.** `planTodoWorker` keeps `model` and `provider` instead of dropping them and runs the
   gate against `controls.desktopModels()` (a new read of `globalSettings.desktopControlModels`).
   A refusal adds nothing. This is early feedback, not the authority.
2. **Start.** The list can change before dispatch, so `select-desktop-control-model` gains an
   optional `pick` input and two pipes before `readCatalog`: `pickDesktopListEntry` (reason →
   `DesktopModelsExhaustedError`, already mapped to `unsupported_model`) and, after
   `firstRunnable`, `requirePicked`, which refuses when the selected entry is not the picked one.
   A picked model that is off or unavailable is refused, not silently replaced by the next entry.

`runStartWork` strips only effort for desktop starts; model and provider reach
`requireHyperneoStartConfiguration`, which already resolves aliases to catalog ids. In
`session-lifecycle.ts` the desktop branch no longer requires `!config.model`: a desktop template
always goes through `selectDesktopControlModel`, with `{model, provider}` as the pick when present.
The recorded `desktopControlChain` is the reordered list, so overload fallback still walks the other
listed models after the pick.

```text
selectDesktopControlModel(entries, endpoints, sources, pick?)
  warnStoredDesktopThinkingLevels → pickDesktopListEntry? → readCatalog
  → buildChain → firstRunnable → requirePicked?
```

## Recorded start configuration

No new fields. The card keeps the target, so `neo.todo.read` `startConfiguration` shows
`requestedModel` = the pick (null when Neo did not choose) and `actualModel`/`actualEffort` from the
started session, as for any start. `confirmHyperneoStart` already refuses a start whose session
model differs from the requested one. `requestedEffort` stays null for desktop todos.

## Neo guidance

Replace "Leave provider, model, effort … out" in `neo.todo.add.md`, the `desktopApps` field
description and `packs/computer-use/instructions.md` step 3 with:

> Omit target.model to use Desktop Control Models in list order. To try a different listed model,
> for example after a worker struggled, set target.model (and target.provider if two providers list
> it) to an entry from that list; anything else is refused desktop_model_not_listed with the valid
> entries. Leave effort and desktopControl out. To switch a running desktop todo, replace it with a
> new todo that names the model.

## Tests

Unit: `pickDesktopListEntry` (match, provider tie-break, ambiguity, absent, empty list, order of the
rest); `selectDesktopControlModel` with a pick that is unavailable refuses instead of falling
through. Operation: `neo.todo.add` keeps a listed pick and refuses an unlisted one;
`neo.todo.read` shows the pick as `requestedModel`.
