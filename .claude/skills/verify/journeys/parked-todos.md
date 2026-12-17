# Detect parked todos

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/todo-waiting-reader.ts verify` with a fresh output directory.

For 20,000 open entries, expect one parked todo, zero ledger lookups and
a reported parkedMs. Closing every entry clears the set. Adding one open
entry at the end restores it. Confirm that the daemon flags the stall once
after the last pull request closes and the proof exits with code 0.
