# Background reads do not hold up requests

Finding a free worker, cleaning up folders, catching up after a restart and
looking up pull request mentions run on their own database reader. The helper
starts an isolated daemon, makes one of those reads take over 1.5 seconds, and
asks for the Neo page and an access check while it runs.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/background-read-cost.ts verify
```

It fails when either request takes over 500 ms. Evidence is
`background-read-cost.json` with the times at rest and during the read, and
`proof.log`.
