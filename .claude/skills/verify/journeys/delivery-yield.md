# Delivery order at SDK handoff

Run from the repository root with Bun 1.4.4 and a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/delivery-yield.ts
```

The real queue hands two messages to the SDK generator after 50,000 synthetic
messages and jobs. Each chat delta must precede its matching yield, in order,
and both jobs must retain their enqueued messages. Check the two elapsed times
and the indexed job search in the log. The original handler prepares four
main-thread reads and fails the zero-read assertion.
