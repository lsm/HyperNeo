# Merge sweep inventory

Run the [watch list check](ledger-watch-list.md). The last phase sets a closure
timestamp on 19,999 rows and runs the merge sweep with two unreviewed pull
requests from different cycles. Neither qualifies for handoff.

Expect a largest batch of two, zero handoff reads and exit 0. The full ledger
must still return 20,001 rows. Compare sweepMs using the same fixture.
