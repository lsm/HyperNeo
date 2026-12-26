# Desktop call audit contention

Use Bun 1.5.0 and Python 3 on macOS with a short scratch path for the socket.
Run from the repository root with SCRATCH set to a disposable directory.

```sh
run=$(mktemp -d "$SCRATCH/r.XXXXXX") &&
env -i HOME="$run" NODE_ENV=test PATH="$PATH" HYPERNEO_DATA_DIR="$run/data" \
  DB_PATH="$run/data/audit.db" bun .claude/skills/verify/desktop-audit-lock.ts
echo "exit=$?"
```

The worker invokes desktop.call against a simulated host while another connection
holds a synthetic database write lock for two seconds. Expect exit zero, at least
1,800 ms elapsed, a longest timer gap below 250 ms and one attributed row when
the call returns. A rejected insert must fail the next call with “audit refused”.
