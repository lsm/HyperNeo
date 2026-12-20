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
todo directly follows the original investigation. A separate investigation
settles when Neo names it in noChangeNeeded and records the finding in outcome.

Check the wrapper exit code and the five check results in result.json.
Repeat with the design argument for design work and without either argument
for the existing producesFollowUp behavior.
