# Resume Copilot work while receipt storage is slow

Run the isolated daemon and its synthetic Copilot CLI with Bun 1.5.0.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/copilot-send-queue.ts 0 resume-slow
```

The proof completes two inputs, removes the latest receipt from the synthetic
daemon data, and restarts the daemon. It sends a follow-up through `work.send`
and holds both the missing receipt check and its atomic publication for 1,200 ms.
Each phase must report asynchronous I/O and a concurrent `system.health` reply
within 250 ms.

Check that the missing receipt recovers its full reply from the persisted
snapshot, the earlier receipt keeps its inode, and the follow-up yields a new
reply after one SDK resume and one send on the same session. The SDK resume
must set `continuePendingWork: false`. The wrapper records the exit code and
removes the isolated daemon data.
