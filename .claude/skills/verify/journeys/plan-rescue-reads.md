# Skip rescue for a plan that is progressing

Run the [plan breakdown journey](plan-breakdown-reads.md) with 20,000 synthetic
sessions. Measure rescueMs from the nudge context response to the next tracker
facts request. The first direct todo, matter or session read adds a modeled 350 ms.

Require positive rescueMs, zero rescueReads and exactly one worker start for
the current revision. The stale draft must still be rejected. Require exit 0.
