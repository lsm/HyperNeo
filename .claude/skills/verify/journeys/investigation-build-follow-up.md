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
an operational change to check implementation outside coding. For a separate
finished investigation, verify that removal is refused and leaves the todo done.
The matter settles when Neo names that todo in noChangeNeeded and records the
finding in outcome. Also verify that implementation in a child matter clears
the gap only once that todo finishes.

Repeat with the design and plan arguments. Neither case accepts a no-change
finding. Both can settle after a build, or be dropped when the human decides
to stop. The plan run uses an untyped plan with design-only sign-off scope.

The design and plan runs also add another todo while the matter is still
open. Once the aged design has a direct coding build, that new todo opens a
separate matter.

The plan run records a verification-only breakdown and confirms that the
matter stays open. It then records a typed implementation step through the
breakdown writer for a separate plan. After sign-off, adding an extra implementation todo to the managed
plan is refused. The completed steps still let Neo settle the matter.
It then adds a replacement for a removed signed implementation todo and
settles that matter when the replacement finishes.

Check the wrapper exit code and result.json (seven checks for investigation,
six for design, and ten for plan).
Run without a mode for the existing producesFollowUp behavior.
