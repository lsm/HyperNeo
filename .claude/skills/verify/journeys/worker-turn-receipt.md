# Record the first observation of a worker turn

Run the [completed turn journey](worker-report-cards.md). Measure the status
reply through the next checkable todo list request. Model a 350 ms delay on
the first direct receipt access after the question lookup.

Require a stored v2 receipt for the dispatched turn, positive replyMs, zero
receiptCalls and exit 0. The plan and job IDs must survive the refresh.
