# An agent pages through work.find past its result budget

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/work-find-paging.ts
```

The helper starts a real daemon with a fresh HOME/data/DB and creates 80
HyperNeo sessions across 40 folders, more than one agent-sized reply holds. It
then calls `work.find` as an MCP (agent) caller and follows each reply's
`cursor` until none comes back. No provider or model is used.

- More than one page is needed, and every page stays within the agent budget.
- Every created session is returned exactly once; no item repeats across pages.
- The last page has no cursor and `more` false.

`$EVIDENCE/work-find-paging.json` records each page's cursor, size and item
count. Use it after changing `work.find` budgeting, ordering or paging.
