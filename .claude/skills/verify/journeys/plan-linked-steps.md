# Check a plan with an indirect step

Run the isolated daemon with a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-plan-build.ts daemon-check
```

Only the build step lists the plan in `after`. Verification follows the build.
Require one checker start with both IDs and both instructions in the delivery.
The CLI verdict covering both IDs must exit 0 and be recorded. Editing the
indirect step must return control to the daemon without a second manual start.
