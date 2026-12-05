# Recover an approved desktop action after restart

Run with the isolated daemon wrapper in SKILL.md. This journey uses no
provider, model ports or native Desktop peer.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-outcomes.ts
```

Press Approve and Don't approve through the real answer RPC. Read the two Work
cards and confirm the approval is recorded as unavailable while the decline
has no effect outcome. The production path has no native effect in this slice.

Run the claim pipeline against synthetic prepared desktop replies in the real
daemon database. While the winning invocation waits for a reply, read the card
as pending and overlap a second invocation. Require one effect. Exercise
confirmed, refused, suspected-noop, unverifiable, missing-effect and lost-reply
results, including an explicit host refusal. A spent refusal, a decline and a
spent historical card never reach the synthetic effect.

Leave one claimed approval pending and restart. Read the real Work cards over
WebSocket. The interrupted action becomes unknown and the recorded results
retain their original values. Replaying spent cards calls no effect.
Keep `observed.json`, `cleanup.json` and
`run-status.json`. The fixture covers the state a crash leaves on disk.
Native Desktop input and worker outcome-note delivery have separate journeys.
