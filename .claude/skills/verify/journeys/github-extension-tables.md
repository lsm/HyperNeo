# GitHub repositories with Space turned on, off and on again

Prove that the watcher reads Space's repositories only while Space has registered its
tables. A synthetic `gh` on the daemon's `PATH` answers every GitHub path, so no key or
network is used. Run from the worktree root with a fresh absolute evidence folder
outside the checkout:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/github-extension-tables.ts
```

Three real daemons open the same database in turn. With Space on, a session subscribes to
one repository's events and a Space watches another. The subscription row is seeded
directly. `github-extension-tables.json` must show `spaceOn` and `spaceBackOn` with both
`sessionRepo` and `spaceRepo` true, and `spaceOff` with only `sessionRepo` true. With
Space off, `refusedWatch` must name the missing storage and `spaceRowUnchanged` must be
true: turning Space off keeps its rows.

Polls run through `space.github.pollOnce`. Real GitHub and webhooks are not covered.
