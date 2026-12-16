# Manual merge notice delivery

Use a fresh evidence directory and the isolated daemon from the Verify skill.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-daemon-merge-sweep.ts human-default handoff-worker
```

With 50,000 unrelated publications, the first unavailable delivery must remain
retryable. Check that the next sweep reports zero main-thread conversation reads
and one visible notice in the conversation. Repeating the sweep or changing the
wording for the same head must leave the original notice intact. The elapsed
time covers the whole sweep, including the synthetic GitHub calls.
