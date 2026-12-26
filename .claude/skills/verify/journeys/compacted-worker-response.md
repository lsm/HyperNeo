# A compacted HyperNeo worker's reply still finishes its todo

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/compacted-worker-response.ts
```

The helper owns an isolated daemon, a fresh HOME and DB, a GitHub stub and a
local fake model on ephemeral ports. It adds a todo with the `worker_response`
check and a `hyperneo` start target, then queues `/compact` behind the worker's
first turn. Compaction stores its summary as a consumed synthetic input with no
consumption sequence.

The daemon must still read the worker's later replies: it asks what remains, the
worker answers with `report` and `remaining: []`, and the todo becomes `done`.
A run that fails to read them leaves the todo `doing` with no question asked.
The poll allows four minutes for the runner to settle the turns. Evidence is
`compacted-worker-response.json`: the model requests in order, the todo row and
the summary rows.
