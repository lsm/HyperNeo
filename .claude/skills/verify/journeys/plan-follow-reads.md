# Follow a plan after sign-off

Run the [plan breakdown journey](plan-breakdown-reads.md) with 20,000 synthetic
sessions. Measure followMs from the sign-off write to the first coding ownership
lookup. The first direct todo, matter or todo session read adds a modeled 350 ms.

Require positive followMs, zero followReads, one worker start for the current
revision and rejection of the stale draft. The journey must exit 0.
