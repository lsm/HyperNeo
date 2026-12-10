# Neo notice authorization lookup

Use the shared proof wrapper with the pinned Bun runtime. Run on an isolated
synthetic daemon; no provider or human database is used.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-notice-lookup.ts verify
```

The helper seeds 500,000 synthetic messages, times absent sender/recipient
lookups, checks their SQLite plan and invokes the registered `work.send`
operation as Neo. A notice to a sender with no matching message must be refused.
It then checks a matching sender and a different recipient and sends an allowed
notice. Evidence contains the plan, lookup and operation times, and the refusal.
Use `baseline` before the index exists; `verify` requires each lookup to finish
within 15 ms. Times are local measurements, not proof of the cause of a
production storage delay. Also run the human history latency journey to confirm
that the new index does not displace the worker-batch history index.
