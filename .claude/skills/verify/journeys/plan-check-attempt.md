# Durable checker for a merged plan

Run both proofs from the checkout under the shared isolation wrapper.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE/sweep" \
  .claude/skills/verify/coding-daemon-merge-sweep.ts plan-check
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE/worker" \
  .claude/skills/verify/todo-plan-build.ts daemon-check
```

The sweep uses synthetic GitHub reads and a controlled work-start boundary.
It checks zero starts while the design is open, one after merge, no duplicate
when the daemon restarts, and a silent attempt at 30 minutes. It checks the
normal worker title and verifies that a missing model or a confirmed refusal
ends the attempt immediately. Each failed or silent attempt wakes Neo once.
An idle signal for Neo after the attempt does not add an attention-round wake. A
retry records its reason and can receive a verdict before work start returns. Reports
for closed attempts, an answer from Neo, and a retry by another session are
refused. Editing a step creates a new attempt, and the sign-off card records
the passing attempt.

The worker proof runs the actual start operation and uses the resulting
worker session to send the verdict through the CLI. Its daemon and model
provider are isolated. After a step edit, the manual start is refused before
another worker starts, and the refusal to sign off tells Neo to wait for the
daemon. The work queue still shows the daemon as the owner. A verdict missing
its attempt ID is refused as a plan-attempt error. Keep both evidence
directories and their exit codes.
