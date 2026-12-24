# The daemon's main thread outranks builds on a busy Mac

```sh
bash .claude/skills/verify/proof-run.sh <absolute-fresh-evidence-dir> .claude/skills/verify/main-thread-priority.ts
```

macOS only. The helper starts a real daemon on a free port with fresh data and reads
thread priorities with `ps`. Require exit zero: the main thread must end above its
starting priority (31 becomes 37), and programs started directly or through the spawn
worker must stay at the starting priority. On the baseline it fails with "The main
thread stayed at 31". It does not load the machine or touch the live daemon.
