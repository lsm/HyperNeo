# Thinking effort preference reaches automatic starts

With Bun 1.5.0 and a fresh absolute evidence directory, run the isolated MCP proof.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/effort-preference-record.ts
```

No model turn runs; the SDK is stubbed only for the judge call. Require exit zero.
Before any value is saved, the judge sees the built-in `effortPreference`
(`medium`, may raise, nothing excluded) and every effort pair. Neo proposes the
model-routing `effort` key with `pack.preferences.ask`; a default that is also
excluded is refused. The card reads "start at `low`, never raise, never use `max`".
After the human applies it, the next automatic start hands the judge that value and
no `max` line. A named model starts at the saved default; an explicit effort
(even an excluded one) still wins and skips the judge.
