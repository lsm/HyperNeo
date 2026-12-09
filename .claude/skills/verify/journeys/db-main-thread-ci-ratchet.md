# Main-thread DB and sync-IO CI guard

The user surface is the CI quality command, not the daemon. No daemon, provider,
browser or database is needed. Run from the worktree root after shared dependency
setup (`bun install --frozen-lockfile`). Set TMPDIR to a writable disposable
directory if the host default is unavailable.

```bash
bun run check:db-main-thread
bun run test:db-main-thread
(cd packages/daemon && bun test ../../scripts/check-db-main-thread.test.ts)
```

The first command builds the daemon TypeScript program (about 10 s) and must
exit zero, printing the explicit count of direct main-thread `db` and `io` calls
and their baseline. The second runs that CLI against disposable Git repositories
with their own tsconfig: a new SQLite call fails and names `file:line method`;
executing a prepared statement counts; a non-SQLite `prepare()` does not; a
`readFileSync` fails while `fs/promises` passes; Space sources count; lifecycle
files and worker entrypoints are exempt; `realpathSync.native` counts; raising a
kind's baseline total fails; removing or moving calls requires `--update`; a missing ref or malformed baseline fails closed.

For a full-source proof, add a disposable file beneath `packages/daemon/src`
that takes a `Database` from `storage/sqlite-compat.ts`, prepares a statement,
calls `.get()` on it and calls `readFileSync`. Run `bun run check:db-main-thread`
and observe exit one with `db: 2 > baseline 0`, `io: 1 > baseline 0` and the
three call lines. Remove only that file, rerun, and observe exit zero. Never
commit the disposable file.

Calls are classified with the type checker by the declaration they resolve to:
`node:sqlite`/`bun:sqlite` and the daemon's SQLite wrapper (`db`), and
`node:fs`/`node:child_process` `*Sync`, `Bun.spawnSync` and `Atomics.wait`
(`io`). `scripts/main-thread-sync-baseline.json` holds per-file debt that must match
exactly; each kind's total may only shrink against the base. Run the CLI with
`--update` after removing or moving calls. The script's short
lifecycle allowlist (schema, DB core, DB lock and the SQLite wrapper) and fixed
worker entrypoint list are exempt. Calls through `any`, dynamic dispatch, or
methods of other wrappers are not attributed. Do not claim runtime lag
improvement.

CI compares the baseline with the fetched dev tip on PRs, or the previous dev
SHA on pushes. A missing comparison ref fails closed; a resolved tree without a
baseline file permits initial adoption only.
