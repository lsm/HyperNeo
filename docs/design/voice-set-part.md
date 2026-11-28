# Voice 7b: set one human-chosen field

Status: design addendum, 2026-11-28. Complete contract for slice 7b in [voice providers](voice-providers.md); 7a is unchanged.

## Choice and cards
Use one preference row per editable field, not a free-text command or a human-only setter.
The voice pack declares these global preferences, with the same key used by `voice.setPart`:

| Key | Preference type | Applied value |
|---|---|---|
| `recorded.provider` | enum `openai`, `deepgram` | that recorded part's built-in 7a preset |
| `live.provider` | enum `deepgram`, `openai-realtime` | that live part's built-in 7a preset |
| `speech.provider` | enum `openai`, `deepgram` | that speech part's built-in 7a preset |
| `recorded.model` | text, non-blank after trimming | only `recorded.model` and legacy `model` |
| `speech.model` | text, non-blank after trimming | only `speech.model` |
| `speech.voice` | text, non-blank after trimming | only `speech.voice` |

Provider cards offer the declared enum alternatives. Model and voice cards use text preferences
so the adapter's current list can supply alternatives. A literal name the human typed, listed or
not, is proposed with only surrounding whitespace trimmed on a single-value apply card. Each card
contains exactly one row and displays the exact value to be stored. After its answer commits, Neo
calls `voice.setPart` with that row's key. Neo never calls `pack.preferences.set`; the card answer
and local human-only setter remain the only row writers. Keys, endpoints, live models and new
providers are not 7b fields.

## Operation and refusals
Input is exactly `{ key: }`, where `key` is one of the six literals above; there is no value input.
Success is `{ accepted: true, key, changed: boolean }`. Refusal is `{ accepted: false, reason }`
with reason `preference_not_chosen`, `legacy_key_host_changed` or `settings_changed_since_answer`.

Like 7a, one immediate gateway transaction reads the selected row and settings, derives the write
from that row, and writes through the settings repository; the operation publishes the settings
update once after a changed commit. The row must be stamped `human` and valid for its declaration.
A missing, non-human, invalid or blank row, or a model/voice request whose part is not configured,
refuses `preference_not_chosen`. A result already equal to the requested part or field is a no-op
success before the write guards. Otherwise the two 7a guards run unchanged: a recorded-provider
preset that would move a legacy inline key to another host refuses `legacy_key_host_changed`; a
settings write at or after the row's floored `set_at` second refuses
`settings_changed_since_answer`. A fresh answer re-records the row and permits retry.

A provider choice replaces only its named part with the preset; a model or voice choice changes
only its named field. Both preserve every other voice field, key and settings field. Recorded and
live provider changes also mirror 7a's legacy `endpoint`, `model`, `streamEndpoint` and
`streamProtocol` fields as applicable. No-op and refused calls write and publish nothing.

## Acceptance, one test per row
| Case | Expected |
|---|---|
| Each of the six human card answers, then `voice.setPart` | the exact row value or named preset is applied; only its part and specified legacy mirrors change; one update is published |
| Adapter-listed and human-typed model/voice values | card, row and settings contain the identical string; no agent rewrite |
| Missing, invalid, blank or non-human row; model/voice with no configured part | refused `preference_not_chosen`; settings and publications unchanged |
| Recorded host change with a legacy inline key | refused `legacy_key_host_changed`; a fresh answer applies after the key is cleared or saved per host |
| Settings edited after, or in the same second as, the answer | refused `settings_changed_since_answer` while output would differ; a fresh answer applies |
| The same apply twice, with an unrelated settings write between | second result is `changed: false`; timestamp and publication count are unchanged |
| Agent calls `pack.preferences.set`, or supplies a value to `voice.setPart` | rejected by the existing human-only policy or input schema; no voice field changes |

Budget: at most 300 new or changed production lines, tests excluded, in one PR. Extend the 7a
pack, preset table, gateway writer and operation/prompt registrations; add one set-part operation
module beside `apply-preset-operation.ts`. No web changes, migration or adapter work. If the
measured diff exceeds the budget, stop and re-slice rather than widening 7b.
