# Todo waits end on merge or at their review time; human holds stay put

Use the shared metadata-only setup in SKILL.md with Bun on PATH and an absolute,
fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-hold-waits.ts
```

The isolated daemon accepts waits, holds and edits through WebSocket operation
RPC, then runs the production todo refresh and attention sweeps. Synthetic PR
responses replace the shared coding reader and synthetic work status keeps the
started worker stopped. The proof reads todos through `neo.matter.read` and checks
the actual digest and wake queues.

`neo.todo.wait` with a named PR ends when that PR merges: an unstarted todo
returns to `todo`, a started one is left for its worker to continue, including
after the next sweep. Each end adds one digest. Missing and unreadable PR
results leave the wait in place. A merged PR outside the wait cannot end it,
and a todo's own check can still finish it. A pending read cannot end a
replacement wait. The operation refuses a wait with no end, invalid conditions
and invalid review times. An identical wait is refused without resetting its
clock. Closed or already-merged PRs refuse new waits. An unconfirmed PR read returns
an operation error without changing the todo. Retrying after a successful read
of an open PR records the wait.

A closed PR is recorded on the failed wait. Neo's waiting list includes the
failed wait even when the todo has never been approved. A title edit appears
on the next 30-minute list. An unapproved wait with a condition also appears
when its review is due. A time-only wait ends then. A human hold refuses a
wait and never wakes Neo, even a month later.

Both started and unstarted steps with a condition wait refuse a hold or pause
decision card. The existing wait still ends when its condition passes.

Observe `todo-hold-waits.json`, `proof.log` and `run-status.json` in the evidence
directory. The helper does not use a real PR, provider, worker or browser.
