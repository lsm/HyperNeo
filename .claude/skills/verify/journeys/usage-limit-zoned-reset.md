# A Claude CLI weekly limit holds until its zoned reset

Use **In-process RPC proofs** in ../SKILL.md. Pick a free `VERIFY_MOCK_PORT`
(the helper uses it and the next port). Run with a fresh RUN/home:

```sh
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test HYPERNEO_USE_DEV_PROXY=1 \
  VERIFY_MOCK_PORT=8710 HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS=0 \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
  bun .claude/skills/verify/usage-limit-zoned-reset.ts "$RUN"
```

The helper is `limit-result-resume.ts` with a different limit text. Its proxy
answers the turn with `429 rate_limit_error` and the Claude CLI wording
"You've hit your weekly limit · resets <h>am (Asia/Kolkata)", three hours
ahead in that zone. The real Claude CLI reports it as an error result.

Pass: the session holds in `rate_limit_cooldown`, reason `limit`, with
`retryAt` exactly the zoned reset plus the 30 s buffer, and no session error.
`evidence/observed.json` records the text, the expected reset and `retryAt`.
Before the shared classifier knew this form, the hold fell back to the
backoff ladder (retry about ten minutes out) and the reset time was lost.

It does not wait for the reset or resume the turn.
