# Ask a question and read it back

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-question-ask-read.ts
```

An isolated daemon opens a card with `neo.question.ask`, reads it with
`neo.question.get`, replaces it, refuses to replace an unknown card and answers
the new one. The read keeps empty fields every card has and leaves unset
optional fields out. No model is called.
