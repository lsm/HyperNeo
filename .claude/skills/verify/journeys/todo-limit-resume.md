# A limited worker's todo waits for the reset, then resumes itself

Use the shared metadata-only setup in SKILL.md with Bun on PATH and an absolute,
fresh evidence directory.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-limit-resume.ts
```

The isolated daemon saves real driver health for `hyperneo` through the
settings store, so `work.adapters` reports `limitedUntil` two hours ahead.
`work.start` and `work.send` run the production `admitDriverLimit` gate on that
saved health and record the call instead of starting a process. The proof runs
the production todo refresh and Neo attention sweeps on a fake clock.

Pass, in `proof.log` and `todo-limit-resume.json`:

- A running todo on the limited driver, once its worker reports its turn
  `done`, and a todo whose start the limit refused, both show `blockedBy: waiting` with a wait that ends at the reset.
  Neither is `failure`, and an hour of attention sweeps adds no Neo wake.
- After the reset, one refresh queues the daemon's own continue ("usage limit
  has reset") to the running worker in `work_delivery_inputs`, and starts the
  refused todo again. Its state is `doing`.
- Neo gets one `stopped waiting at its usage limit reset` digest per todo and
  no wake: not on the next attention sweep, while the continue is still queued
  and the worker still reports `done`, and not an hour later once it runs.
- If a card covers the step at the reset, the conditional wait becomes a card
  wait. The card stays open and no automatic continue is queued.

It does not use a real provider, worker, PR or browser.
