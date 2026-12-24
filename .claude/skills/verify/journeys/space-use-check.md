# Space use check

The user surface is the CI quality command, not the daemon. No daemon, provider,
browser or database is needed. Run from the worktree root after
`bun install --frozen-lockfile`.

```bash
bun run check:space-use
bun run test:space-use
```

The first command must exit zero and print how many files are left that import
`packages/space` and that name a Space table. The second runs the same CLI in
disposable Git repositories and checks the table list against the schema that
only Space creates.

For a full-source proof, add a disposable `.ts` file beneath
`packages/daemon/src` that imports from `../../space/src/` and queries
`space_tasks`. `bun run check:space-use` must exit one and name the file twice.
Add the file to `scripts/space-use-baseline.json` and rerun: it must still exit
one with `may only shrink`. Restore both and rerun for exit zero.

After moving Space use out of a listed file, run
`bun run check:space-use --update` and commit the shorter list.

Matching is lexical over every file under `packages/daemon/src`. `spaces` counts
only as a quoted name or after an SQL keyword.
