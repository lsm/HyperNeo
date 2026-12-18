# Deliver the desktop outcome to the worker

Use Bun 1.5.0 with a fresh evidence directory and a short temporary path for the
synthetic Desktop socket. The helper allocates a free port and stops background
jobs so it can run the registered worker input handler once.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/worker-action-input.ts --dispatch
```

Approve the synthetic typing request through RPC. Expect zero Neo wakes during
the effect and one after it. The fixture clears the space used for audit lookup
so the bound session receives input through the standalone worker adapter.
Require one worker mailbox message with the done outcome and an accepted
answer after the sweep. The host must still see exactly one effect after all
refusals and retries. This proves delivery, not native browser navigation.
