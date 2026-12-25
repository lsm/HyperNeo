# Neo answer scope

Run on the Linux CI runner with Bun 1.5.0 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-timeline-answer-scope.ts
```

The fixture writes 100,000 answers before the isolated daemon starts, and the
database's triggers record each scope. Compare the staged timeline page with the snapshot
and both scope seeks after moving a parent, reparenting a child, and answering
a new card. The evidence records the startup duration, the scope count
and the query plan. Pass requires exit 0 and 100,000 scopes.
