# The Goals tab lists matters that have a done-when

Build web for the checked-out head, then run with the runtime and browser setup
in SKILL.md:

```bash
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-goals-tab.ts
```

The helper seeds one matter without a done-when and four goals: one moving on
its own, one with an open question, one whose step failed and one ended. No model is called. At 1280
and 390 px the Inbox shows the plain matter and the goals that ask or are stuck, but not
the moving one. The Goals tab lists the asking, stuck, moving and ended goals in
that order, each with its done-when. "+ New goal" returns to the chat box.

Pass when `neo-goals-tab.json` has `passed: true`; look at the four screenshots.
