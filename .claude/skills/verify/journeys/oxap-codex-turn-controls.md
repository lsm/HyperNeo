# Manual compaction in an OXAP Codex chat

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
loopback Responses fixture that holds the first reply until the browser queues
the follow-up. No signed-in account is required.

Send a prompt in the browser. While Codex is running, the composer offers
Queue for next turn, and the queued row can be removed. Neither surface offers
Steer. Wait for both answers. Submit `/compact` and check for a Manual
compact boundary. The native relay must record two `turn/start` calls, one
`thread/compact/start` and no `turn/steer`. Check that the loopback model
never receives the literal command. Inspect the queued row and boundary screenshots.

With `/compact` in the draft, voice Send adds synthetic spoken instructions.
The composer explains the limitation and retains both parts without starting a turn.
