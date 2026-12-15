# Recheck repository policy before a daemon merge

Use fresh evidence directories with the synthetic GitHub stub.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-daemon-merge-sweep.ts policy-worker
bash .claude/skills/verify/proof-run.sh "$REVOKED" .claude/skills/verify/coding-daemon-merge-sweep.ts policy-revoke
```

The first sweep has 100,000 unrelated repository preferences. Compare elapsed
time and require one stub attempt for the fixture pull request with zero
main-thread policy scope lookups. The second sweep changes the saved policy
through the preference RPC during checks. It must issue no merge command.
