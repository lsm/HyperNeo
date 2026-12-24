# Findings that are already implemented

Run the isolated daemon proof through the metadata-only wrapper.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/implemented-findings.ts "$(git rev-parse HEAD)"
```

Four matters hold a finished investigation. One merged its own code change. One
merged only documents. One has a coding todo that started after it finished,
without depending on it. One only has a coding todo that ran before it. The
attention round asks for an implementation todo for the documents-only and the
ran-before cases, and only those two matters refuse to settle.

A merged PR is read only where the answer can wait for the database: the
attention round, auto-settle and matter settlement. Placing a new todo and
retiring an open overdue card run synchronously, so there the investigation
still counts as unimplemented: a new todo may join its matter, and an open card
for the whole matter is not retired just because a next todo exists. Neither path sends a reminder.
