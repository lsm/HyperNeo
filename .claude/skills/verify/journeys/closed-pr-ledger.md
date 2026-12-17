# Refresh a todo with closed pull requests

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/todo-waiting-reader.ts verify` with a fresh output directory.

The isolated daemon starts with 20,000 closed pull requests and one open
pull request. Expect one ledger lookup, a reported ledgerMs, and a todo
that stays active until the last pull request closes. The next refresh
must flag the stall once. Require exit 0.
