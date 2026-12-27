# Narrow an idle worker during cleanup

Use the isolated [Verify](../SKILL.md) wrapper with pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/exclusive-worker-workspace.ts --idle-sparse
```

The fixture starts a HyperNeo worker against a loopback model, unloads its runtime
and configures the repository after checkout. The initial sweeps must preserve the
file with no setting, active or waiting work, open files, Git operations or locks,
and local changes including ignored files and a hidden edit.

Open the asset or create an admin lock during status inspection. Both late
changes must prevent narrowing. Occupy the record path during Git checkout
and require `recordFailureRestored: true`, an intact competing file and a
successful retry after removing the fixture.

A refused Git update must leave the asset intact and publish no sparse record.
On retry the Git wrapper requests a session load during checkout. Require
`prematureRecord: false` and `loadedAfterCheckout: true` in the evidence.

Check the zero exit code and `observed.json`. The sweep keeps the checkout,
only the linked index skips the asset, the resumed SDK request includes its
restore command, and archive removes the checkout. Compare the daemon log
entry `Narrowed idle worker worktree` with the remaining tracked files and
free space before and after a sweep.

Require both entries in `namedAndLinked` to be true. A titled worker and an
exclusive worker under a symlinked worker root each keep their asset while
detached or branch-locked. After unlocking, both omit the asset and retain
the sparse record at the path used by the session.

The sweep skips cached sessions, workers bound to live tasks, and external
desktop sessions that can resume without the daemon's worker brief. Existing
archive ownership requirements still apply.

Have Git finish the sparse update but lose its success response. Require
`syncUnavailable: true` during the update and verify the resumed turn and
archive still recognize the exclusions. A separate full checkout with a
record belonging to an old identity must resume without the old restore
command and report `staleRecordIgnored: true`.

After a failed publication, change the exclusion list before retrying.
Require `updatedExclusions: true` and verify both assets disappear.
Run the [session hooks journey](session-space-hooks.md) as well. With Space
enabled, deleting during an idle workspace update must remove the session
from the Space and announce the change.

Unload the worker after Git loses its success response. The next sweep must
publish the matching pending record. Add another directory to the setting.
An edit must block the update until restored, then the next sweep must omit
the added directory and update the record. Require `recoveredPending` and
`extendedExclusions` to be true.
