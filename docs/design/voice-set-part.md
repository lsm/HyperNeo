# Voice 7b: set one human-chosen field

Status: design addendum, 2026-11-28. Complete contract for slice 7b in [voice providers](voice-providers.md); 7a is unchanged.

## Choice and trusted input
Choose #11968's three settings, not its Neo-supplied text proposals. Provider rows would duplicate
7a; a free-text command makes Neo interpret the value; a human-only setter drops the card flow.
Those alternatives are rejected. The voice pack declares three global text preferences:

| Key | Applied value |
|---|---|
| `recordedModel` | only `recorded.model` and the legacy `model` mirror |
| `speechModel` | only `speech.model` |
| `speechVoice` | only `speech.voice` |

Add `input: 'reply'` to these text declarations. `pack.preferences.ask` gains a `reply: Address`
arm (`Address` is `{pack, scope, key}`), with the existing `askId`, `requestId` and `hold` fields
and no value. It opens a reply card from the declaration. Existing `values` or `alternatives` for
an `input: 'reply'` declaration refuse `human_reply_required`, so an invented or altered Neo
proposal cannot become a row. The human's reply has surrounding whitespace trimmed and must then
be non-empty and at most 200 characters; it is validated and written with `set_by: 'human'` in the
existing answer transaction; no proposed value is stored. `neo.question.answer` remains human-only.
After the row commits, Neo calls
`voice.setPart` with its key. The local human-only `pack.preferences.set` remains available.

Dynamic list cards are not 7b: they need a later daemon-owned list that supplies values without
Neo. `neo.speech.catalog` stays human-only. Until then the human types the model or voice name.

## Operation and refusals
Input is exactly `{ setting: 'recordedModel' | 'speechModel' | 'speechVoice' }`; no value or other
field is accepted. Success is `{ accepted: true, setting, changed: boolean }`. Refusal is
`{ accepted: false, reason }`: `value_not_chosen`, `part_not_configured` or
`settings_changed_since_answer`.

One immediate gateway transaction reads the row and settings, derives the write from the row, and
uses the settings repository; publish once after a changed commit. The row must be stamped `human`
and hold a non-blank string, else refuse `value_not_chosen`. Resolve the part through `voiceParts`;
if its endpoint is absent, refuse `part_not_configured`. Equality with the trimmed value is a no-op
before the timestamp guard. Otherwise 7a's guard refuses when settings were written at or after
the row's floored `set_at` second. A retry needs a fresh answer whose floored second is later than
the offending settings second: another answer in that same second refuses again.

The write changes only the selected field, plus legacy `model` for `recordedModel`, preserving
all other voice fields, keys and settings. No-op and refused calls write and publish nothing.

## Acceptance, one test per row
| Case | Expected |
|---|---|
| Value-free reply card; invented/altered `values` or `alternatives`; Neo answer attempt | reply stores only the human's exact trimmed text with a human stamp; old proposal arms refuse `human_reply_required`; Neo cannot answer |
| Each human row, then `voice.setPart` | its value and specified legacy mirror change; everything else is preserved; one update is published |
| Missing, non-string, blank or non-human row | refused `value_not_chosen`; no write or publication |
| Selected part has no configured endpoint | refused `part_not_configured`; no write or publication |
| Settings edit in second S, then fresh answers in S and a later second | the S answer refuses `settings_changed_since_answer`; the later-second answer applies if no newer write intervenes |
| The same apply twice, with an unrelated settings write between | second result is `changed: false`; timestamp and publication count are unchanged |
| Agent calls `pack.preferences.set`, supplies a setter value, or calls `neo.speech.catalog` | rejected by policy or input schema; no voice field changes |

## Measured slices and budgets
Land two PRs from fresh `dev`, in order; exceeding either cap stops for re-slicing.
1. **Trusted reply input — cap 180 production lines.** Only the text declaration, preference ask/answer modules and their prompt/API schema. The measured seam is 176 lines in `preference-questions.ts` plus 63 in `pack-preference-answer.ts`; the existing answer transaction already invokes it. Tests ride this slice; no migration or voice code.
2. **Voice setter — cap 300 production lines.** The three declarations, setter, gateway method, operation/prompt registrations and pack instructions. #11968 at `b97a240` measures 200 production lines including generated `api-surface.json`; tests and verify helpers are excluded. No web, catalog-policy, provider/preset or adapter work.
