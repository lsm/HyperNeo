# A Desktop helper replaces failed and outdated helpers

Run the isolated [wake recovery command](claude-desktop-wake-recovery.md).
After the existing RPC checks, the script exercises the staged helper opener
against the same synthetic Desktop. It seeds a helper with an outdated brief,
then induces a refusal from the current helper before requesting a replacement.

Expect one outdated helper and one failed helper archived, a confirmed forward
from the replacement, Desktop ownership of the recipient, and reuse of the
replacement on the next open. Inspect `proof.log`, `run-status.json` and
`native-events.jsonl`. The live RPC callers continue using the existing helpers
until the wiring change. The synthetic fixture does not verify live Desktop.
