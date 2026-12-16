# Compact a paired worker before sending its next todo

Use a fresh evidence directory and two isolated daemons.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/paired-session-archive.ts --compact
```

The assigning daemon finishes one todo and sends the next in the same matter
to the paired worker. The worker host checks its own start record and live
bindings. An unowned session passes through and a worker with a live todo
requires a replacement. A direct client cannot request preparation.

The fixture simulates the model acknowledging the internal summary command.
Check that the worker host receives that command once and the assigning daemon
records the confirmed reuse before the first delivery. The worker inbox starts
empty and receives the next instruction once through the registered jobs.

Require exit zero and inspect `archive.json` for `ownerExit` zero,
`compact.reuse.result` equal to `compacted` and one entry in `compact.received`.
