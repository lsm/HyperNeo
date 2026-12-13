# Steering and manual compaction in an OXAP Codex chat

Use the shared isolation and pinned Bun in [Verify](../SKILL.md). Build the web
bundle, verify the OXAP archive as in [OXAP settings](oxap-hub-settings.md), and
set `NODE_PATH` and `VERIFY_BROWSER` for Playwright.

```sh
HYPERNEO_SPACE=off TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=ct- \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/oap-workspace-wire.ts "$OXAP" "$RELEASE" "$SHA256" \
  codex-turn-controls "$CODEX"
```

Pass the absolute native Codex executable. The relay answers the account probe
locally and records method names only. Codex uses a disposable home and a
loopback Responses fixture. No signed-in account is required.

While the shell tool runs, click Steer current turn with a second message.
The first model request after the tool must place the guidance directly after
the successful tool output. The browser must show STEERED. At that point the
native relay must have recorded one `turn/start` and one `turn/steer`.
Inspect the active composer and tool answer screenshots.

In a separate turn, queue a follow-up. Confirm that the queued row offers
promotion and the deferred message starts a new turn only after QUEUE-CHECK.
Submit `/compact` and check for a Manual compact boundary. The full run must
record three starts, one steer and one `thread/compact/start`. The model
must never receive the literal command.

With `/compact` in the draft, voice Send adds synthetic spoken instructions.
The composer explains the limitation and retains both parts without starting a turn.
