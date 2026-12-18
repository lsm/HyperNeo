# Count pull requests ready for more than an hour

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/daily-dropped-work.ts off-main` with a fresh output directory.

The isolated daemon seeds 20,001 ledger entries. Exclude closed, unwatched,
waiting and exactly one-hour-old entries. Expect a count of one in the
conversation, zero inventoryReads, a reported statsMs and exit 0.
