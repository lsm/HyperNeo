# Desktop control models in web Settings

Status: proposed. Investigation base: `bfa04104b2f0f9a4523215b9d4f02b6a12c5273d`
(`origin/dev`, 2026-11-29). This page changes no runtime behavior.

## Problem

`GlobalSettings.desktopControlModels` already controls the ordered model chain for desktop workers,
but neither web nor iOS Settings exposes it. Add the smallest web editor: reuse the existing fallback
chain UI, offer only models that can use tools and see screenshots, and preserve current behavior
when the list is empty.

## Placement and mockup

Put **Desktop Control Models** immediately after **Default Fallback Chain** inside Settings →
HyperNeo sessions → Advanced, before Model-Specific Overrides. It is a sibling card with the same
spacing and controls, not a new settings section.

```text
Desktop Control Models
Used in order for desktop workers that don't request a model.
Changes apply to new desktop workers.

1. [logo] Claude Sonnet 5.5       [Default thinking ▾]  [↑] [↓] [×]
          Anthropic
2. [logo] Bonsai 2.5 27B          [High ▾]              [↑] [↓] [×]
          Custom node

+ Add Desktop Control Model
```

Empty state:

```text
No desktop control models configured.
Current default-model and fallback behavior is preserved.
```

The description and empty state together make the default explicit. No extra toggle is needed:
removing the last entry writes `desktopControlModels: []`.

## Reuse and behavior

Reuse `FallbackChainEditor` in
`packages/web/src/components/settings/ModelsSettings.tsx` unchanged for numbered rows, provider
labels, up/down buttons, removal and its optional thinking-level control. Use arrows, not drag and
drop. Reuse `ModelPickerModal` for search, provider grouping, authentication labels and unavailable
states; give it an optional empty-message prop so “No compatible models available” does not claim
that every model is already selected.

- **Add:** open a picker titled “Add Desktop Control Model”. It contains only eligible catalog models
  and excludes entries already in this list. Selecting one appends it and saves.
- **Reorder:** up/down swaps adjacent entries and saves; the existing boundary disabling remains.
- **Remove:** remove immediately and save, matching fallback rows; no confirmation modal.
- **Thinking:** reuse `FallbackThinkingSelect`; changing it updates that entry's `thinkingLevel`.
- **Save:** call the existing `updateGlobalSettings({ desktopControlModels })`. Disable this card's
  controls while a save is in flight and use the same success/error toast pattern as fallback models.
  Update local state only after a successful write. Removing the last entry saves an empty list.

Edits do not reorder or retarget an active worker: its existing `desktopControlChain` snapshot still
wins. New desktop workers read the edited global list.

## Eligible catalog data

The browser must not infer Vision or tool support from model names or a custom endpoint's aggregate
provider flags. Add an optional `desktopControlEligible` boolean to each `models.list` entry and to
the shared/raw model mapping. The daemon computes it with the same eligibility rule used by
`desktopControlChain`: SDK harness support, tool use and screenshot support for built-ins, and exact
per-model capabilities plus Anthropic Messages for custom nodes.

`desktopControlEligible` describes capability, not current availability. The picker filters on it;
the existing `available` flag still decides whether a row is selectable. A temporarily unavailable
but compatible model therefore remains visible and disabled rather than silently disappearing. Other
`models.list` consumers ignore the additive field.

## iOS

Web first; iOS later. This is the smallest delivery and reuses web-only components. The global
setting still applies to desktop workers regardless of which client started them. Do not add a
read-only iOS placeholder or a second native capability filter in this slice.

## Implementation surface

- `packages/daemon/src/lib/session/desktop-model-chain.ts`: expose the existing per-model eligibility
  decision for catalog annotation without creating a second rule.
- `packages/daemon/src/lib/rpc-handlers/session-handlers.ts`: annotate `models.list` entries.
- `packages/shared/src/models.ts` and `packages/web/src/hooks/useModelSwitcher.ts`: carry the additive
  field through the existing model mapping.
- `packages/web/src/components/settings/ModelsSettings.tsx`: add the sibling card, its state and save
  handlers, and the filtered picker.

Component tests cover populated and empty lists, add/remove/reorder/thinking writes, failed saves,
duplicate exclusion, and eligible-but-unavailable rows. Daemon tests prove built-in and custom-node
annotations match desktop-chain admission, including tool-less, Vision-less and wrong-protocol
models. The web verify journey opens Settings, edits the list, reloads to confirm persistence, and
observes that a new desktop worker follows the saved order while an existing worker keeps its chain.

Out of scope: changing model selection or recovery, per-project lists, drag and drop, editing active
workers, and native iOS controls.
