# Reclaim Cargo intermediates after the last worker archives

Use the isolated metadata-only setup with pinned Bun and a free loopback port.

```sh
NODE_PATH="$PWD/packages/daemon/node_modules" bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/copilot-desktop.ts 19386 worker-cargo-outputs
```

Read `cargo.json`. The daemon must claim output for the worker started without
a todo and retain all five synthetic Cargo intermediates after archiving it
while another worker is still active. After the last archive and sweep, check
that zero intermediates remain and the workspace draft and backup still exist.
