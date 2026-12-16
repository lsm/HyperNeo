# Dispatch a plan breakdown

Run the [plan breakdown journey](plan-breakdown-reads.md) with 20,000 synthetic
sessions. Measure dispatchMs from the last tracker facts read before target
selection until the worker receives the plan revision lookup. The first direct
todo, matter or todo session read in this interval incurs a modeled 350 ms delay.

Require a positive dispatchMs, zero dispatchReads and exactly one start for the
current design. Confirm the stale draft is rejected and the journey exits 0.
