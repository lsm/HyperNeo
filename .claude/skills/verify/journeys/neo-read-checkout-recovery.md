# A read checkout recovers from interrupted clones and fetches

Run both scenarios with the shared isolation and cleanup in `../SKILL.md`.

```bash
bash .claude/skills/verify/proof-run.sh "$RECOVERY_EVIDENCE" \
  .claude/skills/verify/neo-read-checkout-sync.ts recovery
bash .claude/skills/verify/proof-run.sh "$SIZE_EVIDENCE" \
  .claude/skills/verify/neo-read-checkout-sync.ts oversized
```

The recovery scenario drives `space.github.pollOnce` over the isolated daemon's
WebSocket. A synthetic Git fixture interrupts a fetch, then stalls fetches with
child processes until the production deadline callback runs. The fixture
shortens the deadlines and uses a `taskkill.exe` double to exercise the Windows
command selection on a POSIX host. The local origin and Git packs are real Git
repositories and objects.

- An initial clone interrupted after creating `.git` leaves both the final
  checkout path and the temporary clone absent. The next poll creates a readable
  detached checkout.
- An abandoned staging directory older than 30 minutes is removed during
  inspection. Recent staging, an unrelated directory and a symlink are preserved.
- Each failed fetch leaves the previous head readable and removes the pack it
  started. The deadline also stops the child process.
- Maintenance removes the aged temporary pack, preserves the recent one, and
  consolidates 51 packs while preserving their objects.
- The next successful poll advances the checkout to a real commit. A repeated
  poll skips Git, and the human checkout retains its uncommitted bytes.

Both scenarios make `du` unavailable. The oversized scenario supplies 5 GiB of
synthetic allocated blocks for one file. The checkout still advances,
`space.github.health` updates the warning when the reading grows to 5.5 GiB,
and Neo's inbox holds one matching note throughout that oversized period.
Dropping below the threshold clears the health warning. A later threshold
crossing queues a new note. CI runs both scenarios through the poll RPC test.

Both wrappers must exit 0. Keep `read-checkout.json` and `resources.json` as
evidence, with `verified` and `resourcesClosed` both true. The fixture uses no
live GitHub repository and allocates no multi-GiB data.
