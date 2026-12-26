# Space plug-ins, on and off

Prove what Space adds to the daemon appears with Space on and is absent with it off. A
scripted model fails the same read six times, so no provider is called. Run each mode
with a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/space-plug-ins.ts
done
```

Both `space-plug-ins.json` files must show `pass: true`.

- On: all eight Space live queries answer, unknown tasks and Spaces are refused,
  `space.task.created` reaches the client with its attempt flag, the `space-coordination`
  skill is listed with its files installed, a GitHub setting is saved and read back, agent
  memory, the audit list and the `session.list` operation answer, memory consolidation has
  run once, and the repeated failure leaves one `friction` entry and a second prompt telling
  the model to stop retrying.
- Off: every Space live query is an `Unknown query name`, `space.github.*` requests have no
  handler, the `session.list` operation is unknown while the web app's `session.list` request
  still answers, no consolidation job exists, the `space-coordination` skill is neither listed
  nor installed, and the same failing session keeps its messages with only the human's prompt.
