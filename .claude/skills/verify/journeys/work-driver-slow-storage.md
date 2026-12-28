# Read work and driver status on slow storage

Use pinned Bun 1.5.0 and a fresh absolute evidence directory for each call. Keep
system tooling on PATH and remove other installed Copilot binaries from PATH so
the Desktop-only fixtures select the expected adapter.

```bash
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/receipt" "$proof/copilot-history-find.ts" 9387 slow-receipt
for mode in slow-journal slow-history slow-catalog slow-channel; do
  bash "$proof/proof-run.sh" "$EVIDENCE/copilot-$mode" "$proof/copilot-desktop.ts" 9387 "$mode"
done
bash "$proof/proof-run.sh" "$EVIDENCE/antigravity-channel" "$proof/antigravity-desktop-history.ts" slow-channel
bash "$proof/proof-run.sh" "$EVIDENCE/antigravity-catalog" "$proof/antigravity-desktop-find.ts" --slow-catalog
for driver in cursor antigravity; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$driver-store" "$proof/$driver-cli-turns.ts" slow-store
done
```

Each fixture injects a 1.2-second delay per probe or read of one synthetic file.
The RPC must still report the expected receipt, turns, capabilities or work
items. Check `run-status.json` for exit code 0 and `slow-file.jsonl` for zero
synchronous calls, at least one asynchronous call and a longest event-loop gap
below 500 ms. The Desktop control journeys also verify the advertised
capabilities, stopped-app behavior, and listener-backed history or control.

Check Desktop routing when a listener appears after the availability snapshot:

```bash
bash "$proof/proof-run.sh" "$EVIDENCE/antigravity-late-archive" "$proof/antigravity-desktop-history.ts" late-archive
bash "$proof/proof-run.sh" "$EVIDENCE/copilot-late-delivery" "$proof/copilot-desktop.ts" 9387 late-delivery
```

Require exit code 0, one archive request per provider, and one Copilot send
from a queued input that waited while the listener was absent.
