# Read a session during transcript validation

Use separate fresh evidence directories on an isolated test host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sdk-recovery-lag.ts --validation
bash .claude/skills/verify/proof-run.sh "$CONTROL" .claude/skills/verify/sdk-recovery-lag.ts --validation --control
```

The recovery fixture resumes a manual session after searching 10,000 synthetic folders.
The first run models a 1,250 ms metadata wait on the recovered transcript. The control has no delay.
Require a metadata observation, an unchanged transcript and a successful resume. The concurrent
session read must finish within 250 ms of the metadata call starting. This isolates the effect
of storage latency without attributing a particular production stall to this path.
