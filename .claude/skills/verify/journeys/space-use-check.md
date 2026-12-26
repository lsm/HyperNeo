# Space use check

The user surface is the CI quality command, not the daemon. No daemon, provider,
browser or database is needed. Run from the worktree root after
`bun install --frozen-lockfile`.

```bash
bun run check:space-use
bun run test:space-use
```

The first command must exit zero and print zero files that import
`packages/space`, zero that name a Space table, zero that declare a Space type or
function and zero daemon exports that only `packages/space` uses. The second runs the same CLI in
disposable folders and checks the table list against the schema that only Space
creates.

For a full-source proof, add a disposable `.ts` file beneath
`packages/daemon/src` that imports from `../../space/src/` and queries
`space_tasks` and declares `interface SpaceThing {}`. `bun run check:space-use` must exit one and name
the file three times.
Delete it and rerun for exit zero.

For the export proof, add `export function extensionOnlyProof() {}` to a new file under
`packages/daemon/src` and call it from a new file under `packages/space/src`. The
check must exit one and name the export. Delete both and rerun for exit zero.

The export check resolves references with TypeScript, over exports and public class
members; a use anywhere else under `packages` or `scripts` counts, tests do not. What an extension is meant to call is listed with
its reason in `sharedWithSpace` in `scripts/check-space-use.ts`, and an entry that
the daemon starts using, or nobody uses, fails too.

There is no list of tolerated files. Only `space-module-loader.ts` may import
Space or declare names starting with `Space`. A query that needs a Space table takes it from the extension:
`SchemaExtension` in `packages/daemon/src/storage/schema/extensions.ts`.

The other three matches are lexical over every file under `packages/daemon/src`. `spaces` counts
only as a quoted name or after an SQL keyword.
