# Slow in-use check

Run the [isolated sweep proof](work-cleanup-sweep.md). Its first sweep holds
the unsaved checkout’s path lookup in `folderInUse` for 1,200 ms. Check
`folderInUse` in `work-cleanup-sweep.json` for one delayed lookup, zero
one-second stalls and a health reply during the delay. Compare the longest
timer delay in milliseconds before and after the change. Require exit zero,
the unsaved receipt and the original draft contents.
