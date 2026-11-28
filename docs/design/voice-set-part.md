# Voice 7b: set one human-chosen field
Status: design addendum, 2026-11-28. Complete contract for slice 7b in [voice providers](voice-providers.md); 7a is unchanged.
## 1. Trusted human input
> Finding 1: “The human-authored text path is still unspecified.”
Choose #11968's three settings, not its Neo-supplied text proposals. Provider rows duplicate 7a;
a free-text command makes Neo interpret the value; a human-only setter drops the card flow.

| Key | Applied value |
|---|---|
| `recordedModel` | only `recorded.model` and the legacy `model` mirror |
| `speechModel` | only `speech.model` |
| `speechVoice` | only `speech.voice` |
Add `input: 'reply'` to these text declarations. `pack.preferences.ask` gains a `reply: Address`
arm (`Address` is `{pack, scope, key}`), with existing `askId`, `requestId`, `hold` and no value.
It opens a reply card from the declaration. `values` or `alternatives` for an `input: 'reply'`
declaration refuse `human_reply_required`, so invented or altered Neo proposals cannot become rows.
The human's reply has surrounding whitespace trimmed and must then be non-empty and at most 200
characters; it is validated and written with `set_by: 'human'` in the existing answer transaction.
No proposed value is stored. `neo.question.answer` remains human-only. After the row commits, Neo
calls `voice.setPart` with its key; local human-only `pack.preferences.set` remains available.
Dynamic list cards need a later daemon-owned list and are not 7b. `neo.speech.catalog` stays
human-only; until then the human types the model or voice name.
## 2. Setter and retry
> Finding 2: “A fresh answer does not necessarily permit retry.”
Input is exactly `{ setting: 'recordedModel' | 'speechModel' | 'speechVoice' }`; no other field.
Success is `{ accepted: true, setting, changed: boolean }`. Refusal is `{ accepted: false, reason }`:
`value_not_chosen`, `part_not_configured` or `settings_changed_since_answer`.
One immediate gateway transaction reads the row and settings and writes through the settings
repository; publish once after a changed commit. The row must be human-stamped and hold a non-blank
string, else `value_not_chosen`. Resolve through `voiceParts`; no endpoint means
`part_not_configured`. Equality with the trimmed value is a no-op before the timestamp guard.
Otherwise 7a's guard refuses when settings were written at or after the row's floored `set_at`
second. Retry needs a fresh answer whose floored second is later than the offending settings
second: another answer in that same second refuses again. The write changes only the selected
field, plus legacy `model` for `recordedModel`; everything else is preserved. Refusals and no-ops
write and publish nothing.
## Acceptance, one test per row
| Case | Expected |
|---|---|
| Value-free reply; invented/altered proposals; Neo answer attempt | only the human's exact trimmed text commits with a human stamp; proposal arms refuse `human_reply_required`; Neo cannot answer |
| Each human row, then `voice.setPart` | its value and specified legacy mirror change; everything else is preserved; one update is published |
| Missing, non-string, blank or non-human row; missing part endpoint | refused respectively `value_not_chosen` or `part_not_configured`; no write or publication |
| Settings edit in second S, then fresh answers in S and a later second | the S answer refuses `settings_changed_since_answer`; the later answer applies if no newer write intervenes |
| The same apply twice, with an unrelated settings write between | second result is `changed: false`; timestamp and publication count are unchanged |
| Agent calls `pack.preferences.set`, supplies a setter value, or calls `neo.speech.catalog` | rejected by policy or input schema; no voice field changes |

## 3. Measured slices and budgets
> Finding 3: “The 300-line budget remains an assertion.”
Land two PRs from fresh `dev`, in order; exceeding either cap stops for re-slicing.
1. **Trusted reply input — cap 180 production lines.** Baseline files: `packages/daemon/src/lib/neo/pack-contract.ts` 209 lines,
`packages/daemon/src/lib/neo/preference-questions.ts` 176, `packages/daemon/src/storage/repositories/pack-preference-answer.ts` 63,
`packages/prompts/src/neo/tools/pack.preferences.ask.md` 4. `packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts:1273`
already invokes answer application. Only these files and regenerated `api-surface.json`; tests ride the slice, with no migration or voice code.
2. **Voice setter — cap 300 production lines.** #11968 `b97a240` measured additions+deletions:
`packages/daemon/src/lib/neo/packs/voice/pack.ts` 30, `packages/daemon/src/lib/voice/set-part-operation.ts` 56,
`packages/daemon/src/storage/repositories/global-settings-writes.ts` 27, `api-surface.json` 73,
`packages/daemon/src/lib/rpc-handlers/index.ts` 4, `packages/daemon/src/lib/operations/neo-discovery.ts` 1,
`packages/shared/src/types/operation-names/neo.ts` 1, `packages/prompts/src/mod.ts` 2,
`packages/prompts/src/neo/packs/voice/instructions.md` 2 and `packages/prompts/src/neo/tools/voice.setPart.md` 4.
Total 200; tests/verify excluded. No web, catalog-policy, provider/preset or adapter work.
