# A Codex turn notification syncs codex-desktop at once

While HyperNeo holds a connection to the shared Codex app-server, its
`turn/started` and `turn/completed` notifications queue the one-adapter sync
for `codex-desktop`, so the `work_sessions` row changes in about two seconds
instead of waiting for the 60 s sync.

```bash
RUN=$(mktemp -d /private/tmp/hn-codex-turn-sync-XXXXXX)
mkdir -p "$RUN/home" "$RUN/bin"
env -i HOME="$RUN/home" PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
  NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" \
  bun .claude/skills/verify/codex-turn-sync.ts 9393 "$RUN"
```

A real isolated daemon starts a `codex-desktop` worker through `neo.todo.add`
on a synthetic shared app-server, which answers `turn/start` with a turn id, so
the connection stays open until that turn completes. The script renames the
thread in the synthetic Codex state database and checks the row has not changed
4 s later. It then sends `turn/completed` on that connection.

Pass: the row takes the new name with a higher `change_seq` within 5 s, and
the script prints `PASS:` and exits 0. Evidence: `$RUN/evidence/observed.json`.
