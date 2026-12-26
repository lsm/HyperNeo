# Space task writes and folder removal

Drive the database lane and session queries that only Space uses, on an isolated daemon with
no model turn. Run each mode with a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/space-owned-moves.ts
done
```

Both `space-owned-moves.json` files must show `pass: true`.

- On: a task is created, renamed and read back; removing a Space folder is refused while one
  active session of that Space uses it, and succeeds after the session is archived.
- Off: the Space request has no handler, the task operation is unknown and a plain session
  still starts.
