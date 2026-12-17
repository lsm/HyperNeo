# A read checkout recovers from interrupted fetches

Run both scenarios with the shared isolation and cleanup in `../SKILL.md`.

```bash
bash .claude/skills/verify/proof-run.sh "$RECOVERY_EVIDENCE" \
  .claude/skills/verify/neo-read-checkout-sync.ts recovery
bash .claude/skills/verify/proof-run.sh "$SIZE_EVIDENCE" \
  .claude/skills/verify/neo-read-checkout-sync.ts oversized
```

The recovery scenario drives `space.github.pollOnce` over the isolated daemon's
WebSocket. A synthetic Git fixture interrupts a fetch, then stalls a separate
fetch with a child process until the production deadline callback runs. The
fixture shortens the deadline for that attempt. The local origin and Git packs
are real Git repositories and objects.

- Each failed poll leaves the previous head readable and removes the pack it
  started. The deadline also stops the child process.
- Maintenance removes the aged temporary pack, preserves the recent one, and
  consolidates 51 packs while preserving their objects.
- The next successful poll advances the checkout to a real commit. A repeated
  poll skips Git, and the human checkout retains its uncommitted bytes.

The oversized scenario supplies a synthetic 5 GiB `du` result. The checkout
still advances, `space.github.health` exposes the partial poll warning, and
Neo's inbox holds exactly one matching attention note across repeated polls.

Both wrappers must exit 0. Keep `read-checkout.json` and `resources.json` as
evidence, with `verified` and `resourcesClosed` both true. The fixture uses no
live GitHub repository and allocates no multi-GiB data.
