# Passing checks decide todo completion

Use the shared metadata-only isolation setup. No provider, model, browser or real
GitHub is needed. The helper owns a daemon on port 0, invokes its actual scheduled
driver-refresh job and reads each ask through the real WebSocket RPC door.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/todo-completion-facts.ts verify
```

The refusing GitHub stub permits only synthetic PR views and issue-state queries.
Merged PR and completed issue checks must finish doing todos even when a coding
assignment has no delivery receipt. They must also finish todos held by an old
human card or worker block. The old todo card retires with its answer still null;
an open PR stays blocked with its human card open, and removed work stays removed.
Full worker reports survive, and another scheduled refresh does not change the
completed rows. This proves automatic completion and public RPC state, not visual
layout, real deployments, or live GitHub state.

The merged-delivery worker also mentions another PR whose owner is unknown.
That incidental link must not hold the named merged-PR check open: the scheduled
refresh must close the todo and the public ask RPC must show Done. Run this
fixture before the fix and retain its failing RPC observation, then repeat on
the fixed tree. Extra owned PRs may remain in the todo view without changing
the verdict of a check that names its required PRs.
Pass `named` instead of `verify` to the same helper for the focused named-PR
regression without the independent legacy-pack and issue-completion fixtures.
This mode also closes a todo whose named PR was closed and replaced by a newer
merged PR owned by the same todo. An owned open replacement must keep it waiting;
unrelated extra PRs remain optional. Named checks can complete while a worker
turn is still incomplete: the required PR facts, not turn completion, decide.

Pass `plan` to exercise declared plans with no dependent steps. A plan added
with `deliveryScope: 'design'` is design-only: its merged PR must finish the todo
through the scheduled refresh, retain its plan type in the ask read, and let the
ask settle through `neo.matter.settle`. A plan with the default implementation
scope also finishes on its merged PR, but `neo.matter.settle` done must be refused
with `successor_missing`. Once a step lists the plan in `after`, settle waits on
that step (`todos_unfinished`) and succeeds after it finishes. A plan recorded
before delivery scope existed (null scope) reads as implementation and is
refused the same way. `neo.todo.edit deliveryScope: 'design'` is always refused
with `design_scope_human`. A `neo.question.ask designScope: true` card gets
daemon wording naming the plan, whatever text Neo sent; Neo cannot retire it,
and the human's press sets design scope. After tightening back to
implementation, the old card cannot be pressed again and a fresh press is
needed before the ask settles.

A synthetic legacy pack is installed at the test daemon's pack seam and returns
both done and an explicit failure. The scheduled refresh must preserve failure
precedence: the public ask read shows the todo blocked by `failure` with that reason. This fixture does
not replace the runner or state reducer. The helper restores the pack seam on exit.

Run against the baseline first: it must fail with a still-doing delivery todo or
a still-blocked human todo, then pass after the fix. The wrapper preserves all
RPC replies, stored rows and stub calls before removing the synthetic HOME/data.
The helper closes the WebSocket and owned daemon in finally, including failures.
For the legacy-precedence regression, the baseline must fail because the same
public read incorrectly shows Done for the conflicting result.

Closed-without-replacement PR judgements must preserve todos blocked
by `failure` instead of replacing their recorded outcome or sending another failure
notice. The same todo must still become Done when its PR merges.
