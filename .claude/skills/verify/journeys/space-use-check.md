# Space use check

The user surface is the CI quality command, not the daemon. No daemon, provider,
browser or database is needed. Run from the worktree root after
`bun install --frozen-lockfile`.

```bash
bun run check:space-use
bun run test:space-use
```

The first command must exit zero and print zero files that import
`packages/space` and zero that name a Space table. The second runs the same CLI in
disposable folders and checks the table list against the schema that only Space
creates.

For a full-source proof, add a disposable `.ts` file beneath
`packages/daemon/src` that imports from `../../space/src/` and queries
`space_tasks`. `bun run check:space-use` must exit one and name the file twice.
Delete it and rerun for exit zero.

There is no list of tolerated files. Only `space-module-loader.ts` may import
Space. A query that needs a Space table takes it from the extension:
`SchemaExtension` in `packages/daemon/src/storage/schema/extensions.ts`.

Matching is lexical over every file under `packages/daemon/src`. `spaces` counts
only as a quoted name or after an SQL keyword.
