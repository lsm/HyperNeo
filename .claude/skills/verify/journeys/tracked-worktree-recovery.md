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
checkout leaves its original location, the staged and working edits remain recoverable, and a
second cleanup reports the checkout absent.

Run the tracked recovery case of the [Desktop worktree journey](desktop-worktree-ownership.md):

```sh
bash .claude/skills/verify/proof-run.sh "$ARCHIVE_EVIDENCE" \
  .claude/skills/verify/desktop-worktree-ownership.ts --tracked-recovery
```

Manual archive, normal completed-task release and the cleanup sweep all refuse
the dirty checkout while the worker is open.
Verify that the working file, staged file and original checkout stay intact.
Once the worker is already archived in its app, the recovery release moves
the edited checkout and returns a recovery directory whose staged and working
contents can be read after removal.

The release relocates an edited checkout to a private recovery directory.
Open the relocated checkout inside that directory for changes that arrived
after the portable snapshot was written. The whole checkout stays on disk
until it can be compacted under the appropriate ownership checks.
