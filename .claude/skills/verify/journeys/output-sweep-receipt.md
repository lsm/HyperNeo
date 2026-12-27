# Output sweep receipt

Run `worker-output-ownership.ts` with the isolated metadata-only daemon setup in
the verify skill. The synthetic native build root contains removable Xcode and
Android intermediates alongside protected files. Check that the owner RPC sweep
reports the output root, exact removed file count and bytes under
`outputs.retained_contents`. It also reports an unreceipted root under
`outputs.not_eligible` and leaves its file intact. Read the same `outputs`
field in a completed `work.cleanup.sweep` job result after deployment.
Run `work-cleanup-sweep.ts` with the same setup to check that a finished
worker archived during the sweep contributes its output removal to that receipt.
The output journey opens a later candidate after an earlier deletion and checks
that `partially_removed_in_use` records both the removal and the keep reason.
It also skips one isolated candidate before removing others. The archive
journey injects a failed redundant receipt read after the root was removed;
the completed removal must stay recorded as such.
