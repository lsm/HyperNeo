# Check the read checkout disk warning

Run the oversized scenario with the shared isolation and cleanup in `../SKILL.md`.

```bash
bash .claude/skills/verify/proof-run.sh "$SIZE_EVIDENCE" \
  .claude/skills/verify/neo-read-checkout-sync.ts oversized
```

The fixture drives `space.github.pollOnce` against an isolated daemon with a
synthetic Git origin. It makes `du` unavailable and injects allocated blocks for
one file to simulate large readings without consuming that disk space.

- At 6 GiB, the checkout advances, `space.github.health` has no warning, and Neo
  receives zero disk notes.
- At 100 GiB, health shows the warning and Neo receives one disk note. A repeated
  poll and a later inspection at 101 GiB keep the note count at one.
- Returning to 6 GiB clears the health warning. A later crossing to 100 GiB
  queues a second note.

The wrapper must exit 0. Keep `read-checkout.json` and `resources.json` with
`verified` and `resourcesClosed` both true. CI runs the same poll RPC scenario.
