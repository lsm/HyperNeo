# Voice 7b: set one human-chosen field
Status: design addendum, 2026-11-28. Complete contract for slice 7b in [voice providers](voice-providers.md); 7a is unchanged.
## 1. Trusted human input
> Finding 1: “Invalid replies have no recovery contract.”
Choose #11968's three settings, not its Neo-supplied text proposals; free-text commands and human-only setters are rejected.
> Finding 3: “The parent design assigns a one-part provider change to 7b.”
7b and #11967 cover only these three fields; the parent now assigns one-part provider changes to later 7c.

| Key | Applied value |
|---|---|
| `recordedModel` | only `recorded.model` and the legacy `model` mirror |
| `speechModel` | only `speech.model` |
| `speechVoice` | only `speech.voice` |
All text declarations use reply-only preference cards; no declaration-layer change is needed.
`pack.preferences.ask` gains a `reply: Address` arm (`Address` is `{pack, scope, key}`), with existing
`askId`, `requestId`, `hold` and no value. It opens a reply card from a text declaration. `values`
or `alternatives` containing a text declaration refuse `human_reply_required`, preventing invented
or altered Neo proposals. The reply is trimmed, must be non-empty and at most 200 characters, and
commits with `set_by: 'human'` in the existing answer transaction; no proposed value is stored.
Before `changeQuestion`, `answerQuestionWithPlanGuard` validates bound replies. Blank or overlong
input returns visible `answer_invalid` on both human doors, leaves the card open and writes no row;
a corrected answer to that same card succeeds. `neo.question.answer` remains human-only. After the
row commits, Neo calls `voice.setPart`; local human-only `pack.preferences.set` remains available.
Dynamic list cards need a later daemon-owned list; `neo.speech.catalog` stays human-only.
## 2. Setter and retry
Input is exactly `{ setting: 'recordedModel' | 'speechModel' | 'speechVoice' }`; no other field.
Success is `{ accepted: true, setting, changed: boolean }`; refusal is `{ accepted: false, reason }`:
`value_not_chosen`, `part_not_configured` or `settings_changed_since_answer`.
One immediate gateway transaction reads the row and settings and writes through the settings
repository; publish once after a changed commit. The row must be human-stamped and non-blank, else
`value_not_chosen`. Resolve through `voiceParts`; no endpoint means `part_not_configured`. Equality
with the trimmed value is a no-op before the timestamp guard. Otherwise 7a's guard refuses when
settings were written at or after the row's floored `set_at` second. Retry needs a fresh answer
whose floored second is later than the offending settings second: another answer in that second
refuses again. The write changes only the selected field, plus legacy `model` for `recordedModel`;
everything else is preserved. Refusals and no-ops write and publish nothing.
## Acceptance, one test per row
| Case | Expected |
|---|---|
| Value-free reply; invented/altered proposals; Neo answer attempt | only the human's exact trimmed text commits with a human stamp; proposal arms refuse `human_reply_required`; Neo cannot answer |
| Blank and 201-character replies through RPC and chat, then a correction | visible `answer_invalid`; card stays open and no row is written; the corrected answer commits |
| Each human row, then `voice.setPart` | its value and specified legacy mirror change; everything else is preserved; one update is published |
| Missing, non-string, blank or non-human row; missing part endpoint | refused respectively `value_not_chosen` or `part_not_configured`; no write or publication |
| Settings edit in second S, then fresh answers in S and a later second | the S answer refuses `settings_changed_since_answer`; the later answer applies if no newer write intervenes |
| The same apply twice, with an unrelated settings write between | second result is `changed: false`; timestamp and publication count are unchanged |
| Agent calls `pack.preferences.set`, supplies a setter value, or calls `neo.speech.catalog` | rejected by policy or input schema; no voice field changes |
## 3. Measured slices and budgets
> Finding 2: “The first slice is still not measured against its 180-line cap.”
Land two PRs from fresh `dev`, in order; exceeding either cap stops for re-slicing.
1. **Trusted reply input — cap 180 production lines.** Measured existing seam → allowed changed lines:
`preference-questions.ts:18-34,63-79,93-139` 81 → 60; `pack-preference-answer.ts:26-61` 36 → 45;
`neo-ask-todo-repository.ts:1221-1241` 21 → 10; `intake.ts:360-392` 33 → 10;
`pack.preferences.ask.md` 4 → 4; `api-surface.json:48228-48385` 158 → 45. Total allowance 174.
`question-operations.ts:946-976` needs no edit. No `pack-contract.ts`, migration or voice code.
The only other text declarations, `stage-preferences.ts:35-58`, have no production ask caller.
2. **Voice setter — cap 300 production lines.** #11968 `b97a240` measured additions+deletions:
`neo/packs/voice/pack.ts` 30, `voice/set-part-operation.ts` 56, `global-settings-writes.ts` 27,
`api-surface.json` 73, `rpc-handlers/index.ts` 4, `neo-discovery.ts` 1, `operation-names/neo.ts` 1,
`prompts/mod.ts` 2, voice instructions 2 and setter prompt 4. Total 200; tests/verify excluded.
No web, catalog-policy, provider/preset or adapter work; per-part provider is 7c, not this slice.
