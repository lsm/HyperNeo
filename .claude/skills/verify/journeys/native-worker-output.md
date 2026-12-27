# Reclaim native build intermediates after a worker finishes

Use the metadata-only setup in the verify skill with pinned Bun and a fresh
evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-output-ownership.ts
```

The helper creates synthetic per-job output roots and calls
`work.cleanup.sweep` over the isolated daemon's owner RPC. It holds a compiler
file open in the finished job and checks that all ten generated files survive
the first sweep. After closing the file, it sweeps again.

Check the exit code and the `native` result in `worker-output-ownership.json`.
The second sweep removes ten Xcode and AAPT2 files, retains seventeen
protected files with their original contents, and preserves the symlink and
receipt. All ten generated files in the live job remain readable. Before the
fix the removal count is zero.
