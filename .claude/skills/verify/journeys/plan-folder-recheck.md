# Recheck a worker folder after a plan check

Run the [plan breakdown journey](plan-breakdown-reads.md) with 20,000 synthetic
sessions. Measure folderMs from the first checkable todo read after the ownership
lookup until the nudge context request. A direct todo or matter read adds a
modeled 350 ms on its first occurrence. Require positive folderMs and zero folderReads.

Run the [folder completion journey](worker-folder-done-gate.md) to verify that
dirty folders still block completion and a later sweep releases clean ones.
