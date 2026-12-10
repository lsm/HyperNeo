# Work after a blocker report clears its reminder hold

Use the shared metadata-only setup and cleanup in SKILL.md:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/blocker-nudge-hold.ts verify
```

The helper owns an ephemeral daemon and three disposable manual sessions. Each
worker ends its turn with `Blocked (needs_human): ...`, and the real refresh
records the triaged report. One worker then gets a delivery, one gets an input
only its transcript shows, and one gets nothing. The saved activity time stays
old, as it does for headless Claude Desktop turns.

Fifteen minutes later nobody is reminded. After 25 minutes the delivery and
transcript workers each get one reminder, and the third gets none. Retain
blocker-nudge-hold.json and proof.log. No model turn or GUI is claimed.
