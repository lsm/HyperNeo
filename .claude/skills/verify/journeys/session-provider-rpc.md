# Session, sign-in, provider and custom endpoint RPCs

Use this after changing the handlers behind `session.*`, `auth.*`,
`providers.*` or `customEndpoints.*`. It boots an isolated daemon, drives each
family through success and refusal paths over the WebSocket, and writes one line
per call with ids and times masked.

```bash
.claude/skills/verify/with-run.sh \
  .claude/skills/verify/session-provider-rpc.sh 9311 /absolute/evidence/after.txt
```

Require `PASS`. For a change that must not alter behaviour, run it on the old
and the new handlers and `diff` the two files.
