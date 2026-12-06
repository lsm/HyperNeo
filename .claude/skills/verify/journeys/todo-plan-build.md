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
the operations, CLI, and desktop MCP paths. The helper submits a passing report
through each path and opens the real sign-off card. It checks all eight refusal
reasons, verifies rejected reports neither write a plan check nor queue a turn,
and observes a failed verdict delivered without a passing check. The CLI exits
nonzero and the desktop MCP tool shows the reason for a mismatched step list.
Keep questions and remaining work in separate reports so they can be accepted
even if a plan check is refused.
The remote author delivery is a fixture. No model turn runs. Keep
`observed.json`, `proof.log` and the wrapper exit status.
