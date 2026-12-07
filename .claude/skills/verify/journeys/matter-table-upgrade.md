# Matter storage upgrades with existing cards and scheduled work intact

Follow SKILL.md for runtime, resource checks and isolation. Starting in a clean,
committed worktree, pass a commit immediately before the column rename. A
commit before the table rename also works:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/matter-table-upgrade.ts "$BEFORE_RENAME"
```

Three real daemon starts use the same disposable database and OS-chosen
loopback ports. The old checkout seeds a parent and child matter, a todo, and
attached and standalone questions, an input binding and a worker start record.
The upgraded daemon reads the matter through both RPC shapes. All five renamed
columns retain their references, foreign-key checks pass, and the same
search index attributes the matter to the historical `'ask'` source. Changing
its title updates search and re-arms a backed-off reminder through the actual
matter table subscription. Restart keeps the new title and search hit.

The helper restores the original checkout and checks that each listener closes.
The wrapper retains the RPC observations and stdout, then removes the synthetic
database and home. No provider or browser is required for this storage journey.
