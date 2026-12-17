# Project reads during duplicate detection

Use a fresh absolute evidence path and the isolated daemon.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/ask-one-per-matter.ts project-reads
```

The project contains 20,000 synthetic matters, including 300 open ones with
qualified references. Expect zero project repository queries on the main
thread for a full pull request URL. Compare fullMs on the same fixture.
Shorthand duplicates must identify the first proposal, while an unrelated
number can open a new one. Expect exit 0.
