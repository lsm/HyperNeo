# Recheck a design while its checker is active

Run the [checker retry journey](checker-brief-retry.md) with 20,000 synthetic
sessions. The owner requests another check while the first attempt is open.
Require plan_check_not_retryable, exactly one checker start and zero direct
todo, matter or pull request reads. Compare recheckMs before and after with
a modeled 350 ms delay on the first direct read.

The remaining journey must reject a different session, allow a retry after
the deadline and exit 0.
