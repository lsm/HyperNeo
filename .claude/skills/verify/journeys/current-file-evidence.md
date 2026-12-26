# Current file evidence

Run the question card through the isolated daemon's WebSocket operations and
the real pack sweep. Use a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/question-retire-when.ts verify --file-verdict
```

Open a card whose `core.evidence` check specifies an absolute verdict file, a
`requiredLine`, and an ISO `modifiedAfter` time. A stale failed report, a stale
pass, a fresh failure that quotes the expected line, and a fresh failure appended
after an earlier pass all leave the card open. A fresh report with the exact
success line as the final nonblank line retires the card with evidence and no
human answer. Replace the report for each run and emit the success line only on
a pass. The check reads regular UTF-8 files up to 1 MiB.

Keep the RPC receipts and wrapper exit status. This proof covers daemon
behavior through the card reader.

For todo completion, run the wrapper with a separate evidence directory and
`.claude/skills/verify/core-todo-checks.ts verify`. The todo without a repository
stays blocked on a failed verdict and completes on a fresh pass. A repository
todo refuses both forms of file evidence without adding a todo.
