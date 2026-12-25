# A card that sends the human into a session opens it

A real isolated daemon holds three workers: one paused on a prompt, one whose
report ends `Blocked (needs_human)`, one running. Neo asks a todo-linked choice
card for each through `neo.question.ask` without `sourceSession`. The first two
cards must carry the worker's session, the third must not. Headless Chromium
then presses Open session on the web card. No provider or model is used.

Build web, put `playwright` where Node resolves it, then run:

```bash
VERIFY_PROOF_RUNTIME=bun TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/waiting-card-open-session.ts
```

Keep `cards.json`, both screenshots, `cleanup.json` and the exit status.
