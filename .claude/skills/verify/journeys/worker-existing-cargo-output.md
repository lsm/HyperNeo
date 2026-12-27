# Reclaim a tagged Cargo cache from an existing build root

Use the isolated metadata-only setup with pinned Bun and a free loopback port.

```sh
NODE_PATH="$PWD/packages/daemon/node_modules" bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/copilot-desktop.ts 19386 worker-existing-cargo-outputs
```

Check `cargo.json` and the wrapper exit code. The fixture starts workers with
pre-existing build and scratch roots. All five intermediates must survive a
sweep with an active owner and a sweep with an invalid tag. After the final
archive and with a valid tag, the sweep must remove all five intermediates and
keep the unrelated object beside the cache, the backup and the workspace draft.
The build root must still have no ownership receipt.
