# Shared coding fact reader code

Run this when changing `fact-reader.ts` or the ref, work, ancestry, merge, branch,
poll or query fact readers. Each runner starts its own isolated daemon with a synthetic `gh`. Run
them one at a time.

```sh
python3 .claude/skills/verify/neo-project-section-db-run.py bun verify
python3 .claude/skills/verify/coding-work-db-run.py bun verify
python3 .claude/skills/verify/coding-ancestry-db-run.py bun verify
python3 .claude/skills/verify/coding-merge-db-run.py bun verify
```

The first reads an issue reference through `neo.project.section`, the others
cover work PR views, deploy ancestry and merge facts. All four must exit 0.

Branch and HTTP page facts have their own live runs: see `coding-branch-db.md`
and `github-ledger-poll-http.md`. Query facts have no production caller, so the
unit tests (`coding-query-writer`, `coding-fact-sharing`) are their proof.
