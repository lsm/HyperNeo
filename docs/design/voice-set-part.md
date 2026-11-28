# Voice 7b: set one human-chosen field

Status: design addendum, 2026-11-28. Complete contract for slice 7b in [voice providers](voice-providers.md); 7a is unchanged.
## Choice and cards
Choose the three-setting proposal in #11968. It covers exactly the recorded model, speech model
and speech voice, leaving provider selection on 7a's existing card. Six dotted preferences with
provider changes would duplicate 7a and add preset and host-change behavior without a new request.
A free-text command would make Neo interpret and author the value; a human-only setter would drop
the card flow. Those alternatives are rejected.

The voice pack declares three global text preferences, using the same keys as `voice.setPart`:

| Key | Applied value |
|---|---|
| `recordedModel` | only `recorded.model` and the legacy `model` mirror |
| `speechModel` | only `speech.model` |
| `speechVoice` | only `speech.voice` |

Each card contains exactly one row and displays its exact value. Neo trims surrounding whitespace
from the human's literal before proposing it; it does not rewrite the name. Text preferences also
allow alternatives from a model or voice list Neo can already read. The existing
`neo.speech.catalog` is human-only, so 7b neither calls it as Neo nor changes its policy: without
a Neo-readable list, use the human-typed literal. After the answer commits, Neo calls
`voice.setPart` with that row's key. Neo never calls `pack.preferences.set`; the card answer and
local human-only setter remain the only row writers. Provider, endpoint and key edits are not 7b.

## Operation and refusals
Input is exactly `{ setting: 'recordedModel' | 'speechModel' | 'speechVoice' }`; no value or other
field is accepted. Success is `{ accepted: true, setting, changed: boolean }`. Refusal is
`{ accepted: false, reason }`, with reason `value_not_chosen`, `part_not_configured` or
`settings_changed_since_answer`.

Like 7a, one immediate gateway transaction reads the selected row and settings, derives the write
from that row, and writes through the settings repository; the operation publishes the settings
update once after a changed commit. The row must be stamped `human`, hold a string and remain
non-blank after trimming, else refuse `value_not_chosen`. Resolve the part through `voiceParts`;
if its endpoint is not configured, refuse `part_not_configured`. A field already equal to the
trimmed row value is a no-op success before the timestamp guard. Otherwise a settings write at or
after the row's floored `set_at` second refuses `settings_changed_since_answer`, exactly as in 7a.
A fresh answer re-records the row and permits retry.

The write changes only the selected field, plus legacy `model` for `recordedModel`, preserving
every other voice field, key and settings field. Providers and endpoints never change, so 7a's
legacy-key host guard has no case here. No-op and refused calls write and publish nothing.

## Acceptance, one test per row
| Case | Expected |
|---|---|
| Each human card answer, then `voice.setPart` | the exact trimmed value is applied to its field and specified legacy mirror; everything else is preserved; one update is published |
| Human-typed and Neo-readable-list values | card, row and settings contain the identical string; no agent rewrite |
| Missing, non-string, blank or non-human row | refused `value_not_chosen`; settings and publications unchanged |
| Selected part has no configured endpoint | refused `part_not_configured`; settings and publications unchanged |
| Settings edited after, or in the same second as, the answer | refused `settings_changed_since_answer` while output would differ; a fresh answer applies |
| The same apply twice, with an unrelated settings write between | second result is `changed: false`; timestamp and publication count are unchanged |
| Agent calls `pack.preferences.set`, supplies a value to `voice.setPart`, or calls `neo.speech.catalog` | rejected by policy or input schema; no voice field changes |

Budget: at most 300 new or changed production lines, tests excluded, in one PR. Extend the 7a
pack, gateway writer and operation/prompt registrations; add one set-part operation module beside
`apply-preset-operation.ts`. No web, migration, catalog-policy, provider/preset or adapter work.
If the measured diff exceeds the budget, stop and re-slice rather than widening 7b.
