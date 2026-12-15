# Pull request owners are saved without holding the database write lock

Only one connection can write at a time, so a long write makes card answers,
message delivery and the job queue wait. Run this after changing how the coding
sweep assigns owners to pull requests.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/ledger-owner-lock.ts
```

The helper fills a fresh synthetic database with 5,000 pull requests, 120,000
worker turns, 30,000 deliveries and 20,000 todos. It runs the owner step through
the real database workers while a second connection keeps writing. It needs no
daemon, model or network. It passes when all 5,000 pull requests get an owner,
the first read and two identical replays each finish in under 250 ms, and no
other write waits more than 250 ms (`longestWriteWaitMs`).

Check the final pull request separately. Worker 499 opened it, but the completed
todo-0 names that PR and binds it to worker 0. The saved owner must be worker 0.
The other 4,999 pull requests must belong to the workers that opened them.
