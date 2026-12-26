# Single-message lookups and reader operation names

Proves `session.messages.byStatus` reads through the reader worker under the
`sdk-status` operation name, and that `session.messages.promotePending` and
`session.messages.retry` find a row only under its own status. No model and no
provider key. From the worktree root:

```bash
RUN=$(mktemp -d /private/tmp/hn-sdk-lookups-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=info \
  bun .claude/skills/verify/sdk-status-lookups.ts "$RUN"
```

Only `"pass":true` with exit 0 is success.
