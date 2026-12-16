# Retry a checker after a design link read fails

Use a fresh absolute evidence directory with the isolated checker fixture.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-daemon-merge-sweep.ts plan-check brief-failure
```

With 20,000 archived sessions, the fixture rejects the design link read on
the first refresh. Require zero starts and no saved attempt. The next refresh
must start exactly one checker without waiting for the deadline. Require the
remaining [checker journey](plan-check-attempt.md) to exit 0.
