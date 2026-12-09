# Standalone proposal storage upgrades an existing daemon database

Use the shared wrapper on a clean, committed, owned checkout with installed
dependencies and current `origin/dev` in its ancestry.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/standalone-proposals.ts
```

The helper restores the original branch after three isolated daemon starts.
The first start seeds an existing standalone question on `origin/dev`. The
upgrade must preserve that card with no served input, store one new proposal
and its standalone card in one transaction, and create zero matters. The
repository gateway returns the draft only in its owning session's pending
list. SQLite refuses to rewrite the draft. A temporary link is writable once
and rolls back with its enclosing matter transaction. A second upgraded start
must observe the same cards and saved draft.

The wrapper saves the observations, log and exit status before removing the
disposable database. This slice exercises schema and repository contracts.
Verify button decisions, chat replies and the UI when their callers are wired.
