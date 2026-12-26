# Chat history survives reopening the database

For changes to database open, close or message rows. From the worktree root:

```bash
bash .claude/skills/verify/with-run.sh .claude/skills/verify/storage-reopen.sh 9411
```

It sends one message to a mock-model session on a fresh isolated daemon, reads
the history and the consumed inputs, restarts the daemon on the same database
and reads them again. Only the final `pass:` line is success.
