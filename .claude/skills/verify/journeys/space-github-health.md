# GitHub health report and per-Space polling

Ask an isolated daemon for a Space's GitHub health report over its real RPC door. A
synthetic `gh` answers every GitHub path, and event and delivery rows are written through
the Space event store, so no key or network is used. Run each mode from the worktree root
with a fresh absolute evidence folder:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/space-github-health.ts
done
```

Both `space-github-health.json` files must show `pass: true`.

- On: a scoped and an unscoped poll run (both partial, because the stub answers the
  repository path with an array so no real git fetch can start), the report counts the watched repository,
  the tracked pull request, the webhook, two status events and one failed delivery, and a
  disabled Space polls nothing.
- Off: `space.github.health` and `space.github.pollOnce` have no handler.

When the report moves or changes shape, run the same script on the base checkout and
compare `health` with times and ids masked.
