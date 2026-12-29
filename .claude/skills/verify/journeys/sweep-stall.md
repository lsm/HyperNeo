# Continue past a pending cleanup read

Use pinned Bun and system tools with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sweep-stall.ts
```

The isolated daemon holds the first evidence read open. The first sweep over
WebSocket must log a read entry and timeout for the same folder, retain it and
save the three other decisions before reading the next batch. The second sweep
must read all six folders. Expect 12 reads, three saved peer decisions and a
maximum timer gap below one second. Run the sweep recovery journey to check
restart behavior with the same checkpoint format.
