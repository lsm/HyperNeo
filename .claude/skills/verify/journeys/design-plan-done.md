# Neo closes a design merged before sign-off rollout

Use the shared metadata-only isolation setup. No provider, model or real GitHub
is needed; a refusing `gh` stub answers only synthetic PR views.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/design-plan-done.ts
```

Each design is a plan todo with a coding `pr_merged` check, blocked as stalled
while its doer never answered the remaining question. Through the registered
Neo operations, `neo.todo.done` must close the design whose PR merged before
one-card sign-off was enabled, and a
build todo added with `after` that design must be accepted as an unstarted todo.
A design whose PR is still open stays refused with `plan_steps_missing`, and a
stepped plan whose design PR is still open still needs its plan check. An
unstarted stepped plan can pin its early-merged design PR with `neo.todo.edit`.
It requires a passing check and button sign-off on the recovered revision.
After sign-off, it refuses a combined edit adding an open PR and marking the
plan done. The daemon check runner completes the signed merge even when the design has a
bound doer who has yet to report what remains. Pinning an unrelated merged PR
alongside an existing merged design is refused with `check_already_met`.
Editing a design’s check to an open PR while its merged PR is still being read
causes completion to return `todo_changed` and the design stays open.
The baseline refuses the merged design with
`plan_steps_missing`. Keep `observed.json`, `gh.log`, `proof.log` and the
wrapper exit status.
