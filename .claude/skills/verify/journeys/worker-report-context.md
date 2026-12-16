# Refresh a running plan worker

Run the [plan breakdown journey](plan-breakdown-reads.md) with 20,000 synthetic
sessions. On the refresh after the worker starts, measure reportMs from the
synced activity response until the worker receives its status request. The
first direct todo, matter, session or pack fact read adds a modeled 350 ms.

Require positive reportMs and zero reportReads. The refresh must preserve the
same plan and job IDs. Confirm the stale draft is rejected and the journey exits 0.
