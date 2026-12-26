# Answer or cancel a built-in question

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/ask-question-settle.ts
```

An isolated daemon opens a question through the built-in AskUserQuestion hook.
One is answered with `question.respond`, one cancelled with `question.cancel`.
Each checks the wrong-ID and already-settled refusals, the hook's decision, the
session state and the saved record. No model is called.
