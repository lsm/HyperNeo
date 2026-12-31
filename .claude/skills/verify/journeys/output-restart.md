# Resume a sweep inside output discovery

Use pinned Bun and system tools on PATH with a new evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/output-restart.ts
```

Two isolated daemons exit during session discovery on successive synthetic roots.
Each checkpoint must include the earlier missing path and exclude the active root
from completed work. The third daemon must restore the root whose final session
check stalls, remove the last idle output and finish with no checkpoint.
The next sweep must collect all three deferred outputs and keep four proof files.

In `events.json`, check the claim, basename and elapsed time on entry and exit
for inventory, candidate scans, open files, session discovery and checkpoint writes.

For ordering between checkout cleanup and the bulk output scan, run:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/worktree-before-output-scan.ts
```

The normal sweep removes and checkpoints one archived checkout before it
checks an unrelated output whose session lookup times out. It keeps the
unchecked output and both evidence files, and removes the eligible sibling.

For a session path that the operating system refuses to read, run:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/output-permission-retry.ts
```

The first daemon reports permission denial before and after output relocation,
restores the moved output, and checkpoints an interrupted sibling. The resumed
sweep retries the two completed permission checks after access is restored.
A subsequent sweep reclaims the interrupted sibling. All three evidence files
remain.

For an expired session lookup with delayed exit notification, run:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/output-session-timeout.ts
```

The daemon kills the expired lookup, keeps its output and reclaims an unrelated
output before the delayed exit arrives. After the exit arrives, the next sweep
reclaims the first output. Both evidence files remain.

On macOS or Linux, verify session checks after output relocation:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/relocated-output-session-paths.ts
```

The sweep checks the unrelated path before and after relocation using inode
metadata on Linux or the scoped metadata lookup on macOS. Neither check uses
the stalled whole-path resolution. Aliases to both locations are recognized,
and the evidence file remains.
