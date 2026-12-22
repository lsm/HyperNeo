# Neo's prompt creates goals that run in rounds

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-create-prompt.ts
```

The helper reads the shipped `NEO_ROOT_PROMPT`. Its `goal.session.create`
instruction must name the human's done-when, a planner and a `neo.todo` sink with a `start` target on
`hyperneo`, and must not name `cadence` or `nudgeEvery`. It then starts a real
daemon with a fresh HOME/data/DB and a loopback ephemeral port. Root Neo opens an
ask and makes that call with its own session's provider, model and thinking
level. No provider or model is called.

- Omitting the standard, planner or sink returns a field-specific error and creates no goal.
- While the matter proposal is pending, creation returns `ask_not_accepted`
  and leaves the matter unlinked. Answer the same card with the human button.
- The goal keeps the standard, planner and sink, and the ask is linked to the goal.
- The goal opens round 1 and its place is `think` or `thinking`.

This does not show a live model following the prompt. Inspect
`goal-create-prompt.json` for the instruction and the created goal.

The helper also passes the live `neo.matter.read` result to the shared preview
before and after creation. Check `preview` in the evidence. The first preview
shows the matter and its existing step without starting work. The second points to the existing
goal. Before starting the goal, the helper submits the full preview as a protected
mandate. Check the short choice card plus its separate document. An open
card cannot save. After a button answer via RPC, increasing the limit must
still fail. Read the approved document back, compare its bytes and hash,
and race two goal creates with the returned path and commit. Expect the
same goal with that revision and one round. Inspect `mandate` in the receipt.

This exercises the normal approval path in an isolated home. It does not
test browser rendering or enforce the mandate at worker dispatch.

Try an approved Markdown mandate and an approved card without a document.
Both must return `goal_preview_invalid` without creating work. Confirm a
structured preview for the same matter and continue.

After confirming ten invoices, submit a changed finish condition of twenty.
Try the original condition with the revision omitted and with a commit
from before the document existed. Each refusal should return
`goal_preview_changed` and leave the matter unlinked. Approve and save tighter
limits, then approve restoring the original limits without saving yet.
The original revision must still be refused while the committed limits
differ. Save the restoration, change an unrelated note and submit the
restored revision twice with `#adoption` appended to the mandate path.
Expect one linked goal retaining that section reference and one round.

Read the first round brief and compare every field with the accepted
preview. Check the first planner's mailbox for the same complete brief in
a session distinct from the owner. This proves queue delivery only.

Approve new limits without relinking the goal. Before and after saving,
expect a review notice and neither set of limits in the brief.

Run the same command with a fresh evidence directory and append
`edit-at-start`. It changes the finish condition through RPC while the
automatic start reads the confirmed document. Expect zero job retries
and exactly one prompt containing the updated condition for round one.
