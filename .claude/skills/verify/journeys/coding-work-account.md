# Pull request size and rework for a todo

Use shared isolation in `../SKILL.md`. This journey needs an ephemeral test
daemon and a local GitHub CLI fixture. It makes no provider calls.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-work-account.ts verify
```

The coding pack observes repeated review and CI failures across PR heads,
then two PRs merge outside the daemon. The account reader must return the
combined size after reading both pages, with test lines separate and docs,
lock files and snapshots excluded. Each rework kind counts at most once per
PR head. A review todo reads the approved head's size. The measurements
must survive ordinary ledger pruning, and repeated sweeps must not reread
complete file lists. An incomplete list leaves the combined size unknown
until a complete retry. Item 8 supplies the public account operation.
