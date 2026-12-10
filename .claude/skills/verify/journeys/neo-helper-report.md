# Neo's helper reports how each item ended

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-helper-report.ts
```

The script boots a daemon with one Neo session and four stuck items on three
matters: three stored notes and one stalled todo that the round finds by
scanning. It runs the daemon's registered sweep, which starts the real helper
session and hands it the items.

`neo.helper.report` is registered but not offered to the helper yet. The script
first checks that the helper's own operations server refuses it, then runs the
registered operation behind the daemon's matter lock as the helper.

Check the wrapper exit code and `neo-helper-report.json`:

- Neo itself cannot report, and a refused report closes nothing;
- each report closes its own item and stores one sentence; a second report of
  the same todo and an unknown todo are refused;
- a matter is free once all its items have ended;
- handled sentences alone do not wake Neo;
- a report still goes through after Neo took the matter back;
- one round then carries the undecided item with its original under P2 and the
  handled sentences under P4, and nothing is sent twice.

No model runs and the job processor is stopped, so the helper never takes a turn.
