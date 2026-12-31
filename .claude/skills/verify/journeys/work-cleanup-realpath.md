# Check responsiveness during worktree cleanup

Run the [hourly worker cleanup journey](work-cleanup-sweep.md) on a fresh
isolated daemon. Its final sweep adds a live session whose workspace is a
symlink to a subdirectory of a cleanup candidate. The fixture delays that one
path lookup by 1,350 ms, at whichever filesystem API the sweep calls.

Require the sweep RPC to keep the candidate as live and retain its subdirectory.
Require one delayed lookup, zero event-loop blocks of one second or longer, and
a successful `system.health` WebSocket reply while the lookup is pending.
Read these counts in `work-cleanup-sweep.json` and check the wrapper exit code.

On macOS, also run `cleanup-personal-paths.ts` with the isolated daemon wrapper.
Check that direct and aliased personal folders are rejected, ordinary aliases
still identify a referenced directory, and the sweep reclaims a verified sibling
while keeping the output with an uncertain reference and both evidence files.
Verify that a sandbox launch failure is retryable and a lookup failure is reported
as a lookup error.

Run `desktop-worktree-ownership.ts --archive-protected-reference` on macOS.
Check that the requested session archives, its worktree is kept with an unverified
reference reason, and the separate session rooted in a personal directory stays open.

Run `scoped-cleanup-inventory.ts` on macOS. Check that the sweep reports the
private project and its alias outside cleanup scope, does not list either
shared worktree directory, and continues to reclaim the verified output.
Check that moving the managed build directory under a personal folder and
linking to it also excludes both the build inventory and its finished output.
An unrelated scratch output is reclaimed and the evidence file remains.
