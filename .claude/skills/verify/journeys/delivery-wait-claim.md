# A newer delivery claim survives a late wait

From `packages/daemon`, use the isolated test environment with no providers.

```sh
bun test tests/unit/lib/job-handlers/message-delivery.handler.test.ts -t 'wait loses ownership'
```

Both cases claim the same queued message again just before the old writer runs.
The offline case must stop before driving a turn. The missing-provider case
must drive once. Check that both return `stale_attempt` without settling the
message and leave the entire newly claimed row unchanged.

The test uses the real queue writer with controlled network and provider
outcomes. It requires no network outage or provider account.
