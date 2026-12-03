# A built-in worker question reaches Neo

Run the isolated daemon proof from SKILL.md with a fresh evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/hyperneo-pending-question.ts
```

The fixture invokes the built-in AskUserQuestion hook and follows the worker
through a synthetic todo. Read the question from `work.status`, refresh the
todo, and relay as Neo. Each prompt queues one wake. The card reader shows the
source and options, and the snapshot shows the todo waiting. A replacement prompt
retires the first card. The replacement contains two questions, with each choice
listed under its question in the card document. Answering both through
`question.respond` retires the second card
and releases the wait. The fixture does not call an external model.

Keep `observed.json` and `proof.log`. On the unfixed daemon, the first status
read shows `needs_you` without a question, and the proof exits nonzero.
