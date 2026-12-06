# Exclusive daemon worker workspace

Read `../SKILL.md` and use its isolated proof wrapper with pinned Bun:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/exclusive-worker-workspace.ts
```

The helper creates a synthetic source repository with a local submodule and
rejects one session insert through a SQLite trigger. It confirms that rollback
releases the claim and removes the checkout and its branch. It then calls
`work.start` with `exclusiveWorkspace: true` on the local HyperNeo adapter. It
checks that the checkout is linked to the source Git repository and has an
initialized submodule. It tries another worker in that checkout and a direct
chat through a symlink to a subdirectory. Both are refused.
The real Claude SDK sends a turn to a synthetic loopback model. While that turn
is held, `neo.session.archive` refuses to archive it. The helper then finishes
the turn and archives the owner. It checks that no process still holds the
checkout and that the checkout remains in the admission slice. Sending and
reopening are refused. A second owner starts in a different checkout.

Read `observed.json` and require a zero exit code from the wrapper.
