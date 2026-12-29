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
