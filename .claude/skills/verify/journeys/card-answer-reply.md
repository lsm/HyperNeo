# Answering a card is confirmed while the answer is still on its way

```sh
bash .claude/skills/verify/proof-run.sh <absolute-fresh-evidence-dir> .claude/skills/verify/card-answer-reply.ts
```

The helper starts a real daemon on a free port with fresh data, makes delivery to the
worker take 12 s and answers a synthetic card over WebSocket RPC. Require exit zero:
the reply arrives in under 10 s, the answer is already saved, and the delivery still
finishes afterwards. On the baseline it fails with "The reply took 12… ms". No model
turn, worker app or live daemon is involved.
