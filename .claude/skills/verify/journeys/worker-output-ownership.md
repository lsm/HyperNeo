# Release disposable worker output

Use the metadata-only setup in SKILL.md with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-output-ownership.ts
```

With npm and Node on PATH, verify that cleanup preserves the source archive of
a retained offline npm exec installation:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/npm-exec-source-archives.ts
```

The sweep keeps the source archive identified by the installation's lockfile,
removes unrelated npm cache data, and keeps a neighboring evidence file.

Read `worker-output-ownership.json`. Archiving one of two owners keeps both
roots. Todo release archives the last owner and removes idle scratch. An open object file keeps
builds. After closing the file, a source backup protects the folder until moved
to the retained workspace. The next sweep removes builds. Pre-existing and
replaced directories retain their object files after archive and sweep.

The sweep keeps the original receipt for a replaced directory and drops it
when the path disappears. A missing session or unusable worker alone cannot
prove completion. Without a confirmed archive, retain the output for recovery.

Check that Swift module metadata is reclaimed alongside compiled output.
An archive without completed resource cleanup must keep its object file across
a sweep. A symlinked build parent must allow first and repeat sandbox starts
without granting cleanup ownership of the redirected directory.

Run the [Desktop worktree journey](desktop-worktree-ownership.md) with a
separate evidence directory. In `desktop-reopened-worker.json`, check that
`opening.claimed` and `opening.kept` are both true. The unsandboxed Codex
opening turn must see both receipts before it writes an object file. Cleanup
for the previous owner must leave that file intact during startup.

Check all four flags in `races`. Change the object in place after the idle
scan, then open it for writing during the next sweep. Both attempts must
leave the file at its original path. Reopen a session through RPC and verify
cleanup cannot acquire the lease during restore or remove live output afterward.

For a malformed ownership receipt, run a separate isolated proof:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/output-receipt-rpc-proof.ts
```

The first cleanup must keep the root whose receipt was replaced by a FIFO and
still reclaim the next completed root. A second cleanup must reclaim the first
root after its original receipt is restored. Check the three counts in the log
and require exit code zero. Use macOS or Linux, where the fixture can make a FIFO.
Repeat with conflicting npm exec lockfiles, then with malformed lock metadata.
Require both archives to remain because the installation references cannot be
verified.

Run the installation proof with Node and npm on PATH:

```sh
bash .claude/skills/verify/proof-run.sh "$INSTALL_EVIDENCE" .claude/skills/verify/npm-exec-output.ts
```

Check that the confirmed installation is removed, local edits and unverified
entries stay, and its source archive is reclaimed by the following sweep.
