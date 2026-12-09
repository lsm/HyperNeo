# Pull request owners are saved without holding the database write lock

Only one connection can write at a time, so a long write makes card answers,
message delivery and the job queue wait. Run this after changing how the coding
sweep assigns owners to pull requests.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/ledger-owner-lock.ts
```

The helper fills a fresh synthetic database with 1,150 pull requests, 60,000
worker turns, 30,000 deliveries and 9,000 todos, then runs the owner step. It
needs no daemon, model or network. It passes when all 1,150 pull requests get an
owner and the write transaction (`lockMs`) takes at most 250 ms.
