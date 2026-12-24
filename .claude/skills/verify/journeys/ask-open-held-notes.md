# Opening an ask with many reports waiting for Neo

Opening an ask or a todo also shows what Neo's helper said about it. That comes
from the reports waiting for Neo, which can be many, so it must be read in the
database worker and never hold up the daemon.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/ask-open-held-notes.ts
```

The helper boots an isolated test daemon with 3,000 synthetic waiting reports of
8 KB, then opens one ask (`neo.matter.read`) and one todo (`neo.todo.read`) over
the real WebSocket. End state: both show the one helper sentence that belongs to
that ask and not the other ask's, run no ask, todo, queue or binding query on the
main thread, and block it for less than 100 ms. The reply and block times are
printed. Exit status is non-zero on any miss.
