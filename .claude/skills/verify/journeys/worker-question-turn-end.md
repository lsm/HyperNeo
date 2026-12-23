# Relay a worker question after its turn ended

Use the shared metadata-only setup and cleanup in SKILL.md:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/worker-question-turn-end.ts verify
```

The helper owns an ephemeral daemon and two disposable manual sessions. The
worker files a `question` report through `message.send`, then ends its turn and
the real refresh sees it idle. Neo then relays with `neo.question.ask` kind
`relay`, which must open one card. Before the fix it answered
`no_worker_question`. Retain worker-question-turn-end.json and proof.log. No
model turn or GUI is claimed.
