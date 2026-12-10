# Delivered work inputs get a change position

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/work-delivery-change-seq.ts
```

The helper starts an isolated daemon, so startup runs the migration that adds
`work_delivery_inputs.change_seq`. As a synthetic Neo it sends two
instructions to an idle synthetic HyperNeo worker and one to a missing worker
through `work.send`, and waits for the worker-input jobs to record outcomes.
It requires positions 1 and 2 on the delivered rows, in send order, a null
position on the failed row, and exactly two `work_delivery_inputs` change
notices on the daemon's reactive database. `observed.json` holds the rows.
