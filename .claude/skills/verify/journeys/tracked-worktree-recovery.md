# Tracked worktree recovery

Use the isolated proof wrapper with pinned Bun:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/tracked-worktree-recovery.ts
```

The fixture writes staged and unstaged edits to the same file, changes a binary
and deletes a tracked file. It restores the receipt into a new Git checkout
and compares both the index and working files. A second capture changes the
source while the index is being rechecked. It must leave the newer edit intact
and publish no second receipt.

The same fixture calls the production Git cleanup against a finished worktree
with a local bare origin. Verify it retains an unexplained untracked file and
keeps the checkout. Once that file is removed from the fixture, verify the
checkout and its Git registration are removed and the staged and working edits
can be restored from the receipt. A second cleanup reports the checkout absent.
The fixture keeps a complete recovery checkout if a session claims it after
relocation, if a process opens a file during the last ownership check,
if a session opens during the open-file scan, or if an edit arrives during
final verification.

Run the tracked recovery case of the [Desktop worktree journey](desktop-worktree-ownership.md):

```sh
bash .claude/skills/verify/proof-run.sh "$ARCHIVE_EVIDENCE" \
  .claude/skills/verify/desktop-worktree-ownership.ts --tracked-recovery
```

Manual archive, normal completed-task release and the cleanup sweep all refuse
the dirty checkout while the worker is open.
Verify that the working file, staged file and original checkout stay intact.
Once the worker is already archived in its app, the recovery release returns
a receipt and reclaims the checkout. Restore the staged and working states
in a fresh checkout. Check that the recovery directory holds no full checkout
and that Git has no relocated worktree registration. The Claude Desktop retry
checks both a project worktree opened through a symlinked project path and a
worktree under the daemon-managed root. The Codex retry also checks that a
session opened during relocation using the original physical path keeps the
relocated checkout and its edits, even when the archived session used a
symlinked path.

If the final ownership, content, or receipt checks fail, open the relocated
checkout in the recovery directory for changes that could not be compacted.

Run the Desktop proof with `--untracked-recovery` to verify that the active
worker's untracked draft blocks release, the archived worker's ordinary draft
restores byte for byte, and a symlink keeps the checkout. Repeat with
`--untracked-recovery --late-untracked-edit` and check that both draft versions
survive.
