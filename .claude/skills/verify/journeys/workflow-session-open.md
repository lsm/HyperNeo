# Open a workflow session, Space on and off

Prove what happens when the daemon opens a workflow worker's session: Space prepares it
first with Space on, and it opens like any other session with Space off. The model is
scripted and all data is synthetic. Run each mode with a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/workflow-session-open.ts
done
```

Both `workflow-session-open.json` files must show `pass: true`.

- On: a worker whose task is still running gets its worker operations before the model reads
  its message, and `workerServers` lists its memory and operations servers. A worker whose task is gone is refused on reset and on answering a question.
- Off: no session is prepared or refused; the same worker sessions reset, and a message
  reaches the model.
- Both: a plain session takes a message and resets.
