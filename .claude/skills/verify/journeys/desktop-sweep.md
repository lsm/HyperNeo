# Verify the desktop sweep

Build the embedded host as in the desktop CI job. Run the worker driver
journeys for sweep verification, ended todos, background input, open tab
leases and shutdown during close. Expect one verified closure before cover
and one under the fixture guardian. A successful event with a surviving
tab must keep its record. A confirmed missing window counts zero.

On an isolated signed Mac with existing Chrome automation access, leave
a live worker tab, an untracked tab and Safari and Firefox windows open.
End a second worker with a recorded tab. Refresh twice under cover, then
repeat fully locked. Compare browser counts with the starting inventory.
Only the ended tab may close. Check for zero prompts, raises, guardian
starts or extra keep-alives. With access unavailable, expect zero closes
and a retained record until an authorized refresh. Record counts only.
