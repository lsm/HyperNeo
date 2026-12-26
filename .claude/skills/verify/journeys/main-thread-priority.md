# The daemon's main thread outranks builds on a busy Mac

```sh
bash .claude/skills/verify/proof-run.sh <absolute-fresh-evidence-dir> .claude/skills/verify/main-thread-priority.ts
```

macOS only. The helper starts a real daemon on a free port with fresh data and reads
thread priorities with `ps`. Require exit zero: the main thread must end above its
starting priority (31 becomes 42 or 47, depending on how it was started) and be the only thread whose priority is fixed (`R`),
so macOS cannot lower it on a busy machine. Programs started directly or through the
spawn worker must stay at the starting priority. With a priority macOS may lower (37)
it fails with "Only the main thread must keep a fixed priority". It does not load the
machine or touch the live daemon.
