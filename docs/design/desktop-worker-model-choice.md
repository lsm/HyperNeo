# Neo picks a desktop worker model from the list

Status: proposed. This page changes no runtime behavior.

## Problem

Desktop workers always start on the first runnable entry of Settings > Models > Desktop Control
Models. `neo.todo.add` and `work.start` both strip `provider`, `model` and `effort` from a desktop
todo's target (`withoutDesktopWorkerIdentity`), and session creation only consults the list when
no model is set. When one model struggles, Neo cannot say "try the next one". Let Neo name a model
for a desktop todo, but only one that is already in that list. No choice keeps today's list order.

## Where the choice goes

The todo's start target, as for any other worker: `target.model` with an optional `target.provider`.
`effort` stays stripped; the worker uses the thinking level saved on that list entry. No new field,
table or settings UI.

- `neo.todo.add` and `neo.todo.edit`: for a desktop todo, keep `model`/`provider` and drop only
  `effort`. To switch a struggling worker, Neo edits the target and retargets the todo.
- `work.start`: the desktop branch keeps `model`/`provider` and still skips the identity gate.
- `createDriverSession` passes the choice as `config.model`/`config.provider`, as it already does.
- Session creation: for the desktop template, a set model no longer bypasses the list. It is passed
  into `selectDesktopControlModel` as `requested`.

## Validation

One pure function in `desktop-model-chain.ts`, used by every step above:

```ts
pickDesktopEntry(list: FallbackModelEntry[], requested: { model: string; provider?: string })
  : { value: FallbackModelEntry } | { reason: string }
```

It matches the exact model id (and provider when given) against the saved entries. Zero or several
matches refuse with `desktop_model_not_in_list`, naming the list's entries as `provider/model`. An
empty list refuses too.

- `neo.todo.add`/`neo.todo.edit` run it against the saved settings list, so a wrong pick is refused
  before any todo is written. The settings read is the pipeline's input; the gate stays pure.
- `select-desktop-control-model` gains a `pick` step after `buildChain`: with no request it is a
  pass-through; with one it requires the entry to be in the eligible chain and runnable, else
  `DesktopModelsExhaustedError` with that entry named. It never falls back to another entry: Neo
  asked for this one. The list may have changed since the todo was added, so the check repeats here.
- The recorded chain puts the picked entry first and keeps the rest in list order, so overload
  recovery still walks the list from there.

## Recorded start configuration

Nothing new is stored. `neo_todo_sessions.target` keeps the requested `provider`/`model`, and the
observed model and effort are recorded from the session as today, so requested and actual sit
side by side. `confirmHyperneoStart` already refuses a start whose session model differs
from the request. Without a pick, target stays empty and the actual model is the list's first
runnable entry, as now.

## Neo guidance

Same PR series, in `packages/prompts/src/neo/packs/computer-use/instructions.md`: replace "Leave
provider, model, effort and desktopControl out" with: leave them out to use the list in order;
to pick another, set `target.model` to an id from the list; never set effort or desktopControl. The
computer-use pack appends the current list as data to its instructions, the way the delegation pack
appends its preferences, so Neo sees the valid ids.

## Slices

1. Build: `pickDesktopEntry` and the `pick` step in `select-desktop-control-model`, with tests.
2. Wire: keep the pick through `neo.todo.add`/`edit`, `work.start` and session creation.
3. Prompt: guidance text and the listed models in the computer-use pack.

Tests: a listed pick starts on that model and the todo records it; an unlisted pick is refused by
`neo.todo.add` with the list in the reason; no pick starts on the first runnable entry; a listed
but unavailable pick refuses instead of falling back. Verify drives Neo over RPC to add a desktop
todo with a picked model and reads the worker session's model.

Out of scope: settings UI, effort choice, models outside the list, remote daemons.
