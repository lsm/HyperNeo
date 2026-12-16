# Look up a pull request with no matching worker

Run `unmatched-turns.ts` through `proof-run.sh` with a fresh evidence directory.
The worker fixture has 20,000 todos and 120,000 turns. Require empty results
for an unassigned todo and an unknown pull request, zero compaction scans,
and unchanged result hashes for the control reads.

Run `pr-auto-attach.ts` separately through the same wrapper. Require one unique
owner, unchanged ambiguous and claimed requests, two deliveries to the right
worker, no Neo wakes and exit 0.
