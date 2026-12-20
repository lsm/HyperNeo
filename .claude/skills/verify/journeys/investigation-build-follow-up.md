# Investigation build follow-up

Run the isolated daemon proof through the metadata-only wrapper.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/todo-follow-up.ts "$(git rev-parse HEAD)" investigation
```

The fixture finishes an unflagged investigation with another investigation as
its direct successor. The later investigation has its own build. Check that
the driver refresh leaves the matter open and the attention sweep names the
original investigation. Explicit settlement is refused until an implementation
todo directly follows the original investigation. Add that todo through Neo’s
operation after the investigation is two days old. The investigation run uses
an operational change to check implementation outside coding. A separate investigation
settles when Neo names it in noChangeNeeded and records the finding in outcome.

Repeat with the design and plan arguments. Neither case accepts a no-change
finding. Both can settle after a build, or be dropped when the human decides
to stop. The plan run uses an untyped plan with design-only sign-off scope.

Check the wrapper exit code and the five check results in result.json.
Run without a mode for the existing producesFollowUp behavior.
