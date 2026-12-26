# Reclaim a finished todo checkout

Run the [exclusive workspace proof](exclusive-worker-workspace.md) with pinned Bun.
The sweep case starts a local SDK worker through the internal work.start operation
for a synthetic coding todo. It omits the exclusiveWorkspace option. Once the
turn finishes, the fixture binds the worker, marks the todo done and invokes
work.cleanup.sweep over RPC.

Require exit code zero. In observed.json, generatedSweep.receipt.removed must
include the worker checkout and generatedSweep.remains must be false. All five
retained entries must still exist. An archive refusal for a dirty folder also
counts as preservation. Check that pruning.unpublished remains true.
