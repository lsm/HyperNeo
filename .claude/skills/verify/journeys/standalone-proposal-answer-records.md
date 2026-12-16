# Proposal answers in chat

Build web for the current commit and use the shared Verify browser setup.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/standalone-proposals-wire.ts --web
```

Neo opens two real proposals. In the paired web chat, click Skip and 去做.
Both questions become single answer recaps, with the recorded button label on
each. Open both recaps and check that the full matching question and label appear
in a read-only dialog. Only the approved proposal opens a matter.

The same run drives proposal approval and decline through human RPC. The
snapshot keeps both records without a matter association. With newer synthetic
answers it returns exactly 30 eligible records, preserving attached answers and
the answer-time tie break, including a worker-owned answer and excluding another
Neo conversation. Retain the screenshots, JSON, and wrapper status.
