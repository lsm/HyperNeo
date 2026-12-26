# OpenAI Responses stream endings

Run the OpenAI Responses bridge against local fixtures from an isolated test
environment with Bun 1.5.0. The helper opens a free loopback port and stops the
bridge after eight requests.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/responses-stream-end.ts
```

Use a fresh absolute path for `$EVIDENCE` each run. Compare the four JSON records
in `proof.log` on the base and the change. They include upstream request bytes,
SSE through `message_stop`, and warning text. The follow-up requests show whether
the bridge cached reasoning after each stream ending.
