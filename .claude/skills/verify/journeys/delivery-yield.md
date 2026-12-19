# Delivery order at SDK handoff

Run from the repository root with Bun 1.5.0 and a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/delivery-yield.ts
```

The real queue hands two messages to the SDK generator after 50,000 synthetic
messages and jobs. Each chat delta must precede its matching yield, in order,
and both jobs must retain their enqueued messages. Check the two elapsed times
and the indexed job search in the log. The original handler prepares four
main-thread reads and fails the zero-read assertion.

The query runner also replaces the active query, defers a message, and clears
the queue between the worker snapshot and its return. None of those messages
may reach the SDK, processing state, or chat. Only the following message may
pass after deferral. The deferred row must remain deferred.

Replace a query just after the writer commits consumption. The committed
message must still reach the SDK and publish both its chat and status updates.
Defer a Neo coordinator input during the read and check that only the following
message enters processing.
