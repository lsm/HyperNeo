# A message can wait without spending its parking budget

From `packages/daemon` in the isolated test environment, run:

```sh
bun test tests/unit/lib/job-handlers/message-delivery.handler.test.ts -t 'no network|no provider'
```

An offline human send must wait before driving a turn. A missing provider
must preserve the requested retry time even with the budget exhausted.
Neither case may call the budgeted parking writer. Then check the
[replacement claim](delivery-wait-claim.md) with the real queue writer.
