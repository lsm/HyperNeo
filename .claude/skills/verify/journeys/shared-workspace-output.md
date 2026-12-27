# Reclaim output from one of two jobs in the same workspace

Run the [worker output journey](worker-output-ownership.md) with synthetic data.
Read `sharedJobs` in `worker-output-ownership.json`.

The two opening messages must give four distinct directories. Reopening the
finished owner keeps both of its directories. Once it closes, an open object
file keeps builds while the sweep removes scratch. Closing the descriptor
allows the next sweep to remove builds. Both files belonging to the other
job must remain unchanged while its Desktop session stays open.

Check that the first mailbox handoff sees the todo ID and that resuming
either sandbox restores write access to its own build and scratch folders.
Run the [Desktop journey](desktop-worktree-ownership.md) to compare the
imported settings with the job's build folder and verify checkout release.
Run `todo-release-probe-sessions.ts` with the same wrapper in a fresh evidence
directory. Both the legacy and job-specific probe must be archived.

A rejected mailbox handoff must leave a released worker and zero roles.
For a session with only a sandbox marker, check that the generated prompt
and environment point to the same job output directories.
