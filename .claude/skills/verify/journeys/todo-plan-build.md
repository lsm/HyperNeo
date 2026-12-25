# Build the plan check

Run from the current tree with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-plan-build.ts
```

The helper starts an isolated daemon and invokes its registered work, messaging
and question operations. It verifies that an unmarked todo cannot start a
checker and refuses a marked plan with zero live steps. The checker brief
includes the recorded steps, the coding pack's checks, and instructions for
the operations and CLI paths. The helper submits a passing report
through each path and the worker MCP tool, and opens the real sign-off card. It checks all eight refusal
reasons, verifies rejected reports neither write a plan check nor queue a turn,
and verifies that a failed verdict replaces a pass. A bound card refuses
a recorded chat reply and accepts a human button answer. Editing a step
without changing its ID or changing the design PR head invalidates the check
and the sign-off card. The helper verifies the daemon's port closes afterward. The CLI exits
nonzero and the worker MCP tool shows the reason for a mismatched step list.
Keep questions and remaining work in separate reports so they can be accepted
even if a plan check is refused.
The remote author delivery is a fixture. No model turn runs. Keep
`observed.json`, `proof.log` and the wrapper exit status.
