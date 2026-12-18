# Candidate handoffs

Run the [watch list check](ledger-watch-list.md). In its final phase, the daemon
publishes a human merge notice for a current candidate and another for a closed
pull request. The sweep should return only candidate 1 from 20,001 ledger rows.

Compare handoffMs with the same fixture before the change. Expect exit 0,
including the checks that a changed head or removed watch invalidates the match.
