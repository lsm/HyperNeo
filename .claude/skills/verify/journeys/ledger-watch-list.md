# Watch list filtering

Use Bun 1.4.4 from the repository root. Set RUN to a fresh absolute scratch directory.

```sh
mkdir -p "$RUN/tmp"
env -i PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin" NODE_ENV=test \
  HOME="$RUN/home" TMPDIR="$RUN/tmp" HYPERNEO_DATA_DIR="$RUN/data" DB_PATH="$RUN/data/daemon.db" \
  bun .claude/skills/verify/ledger-watch-list.ts "$RUN"
```

The daemon saves a watched alias through RPC. Only its canonical pull request
should appear among 20,001 rows. Removing the alias must hide it on the next
worker read. Expect at most two watch checks on the same inventory and exit 0.
