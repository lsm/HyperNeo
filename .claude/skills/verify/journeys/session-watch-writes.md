# Answer a card during a partial session refresh

Run the isolated card journey with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/card-answer-devices.ts
```

The watcher starts with 10,000 synthetic sessions and receives an incomplete list
containing one new session. A fresh repository must see all 10,001 sessions.
The change triggers must record one insert and no other writes. The human RPC
must answer the open card in under 250 ms including client startup. Compare
`watchMs`, `changed` and `answerMs` in the evidence. This measures concurrent
requests and does not simulate a slow disk commit.
