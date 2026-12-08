**A new worker starts with saved memories that match its todo.**

Build web from the checkout and run the resource check as described in SKILL.md.
Choose two free ports and a persistent absolute output path outside the run.

```sh
VERIFY_MOCK_PORT=9342 .claude/skills/verify/with-run.sh bash -c \
  'bash .claude/skills/verify/neo-memory-worker-brief.sh 9341 "$RUN" "$1"' bash "$PROOF"
```

The journey opens Neo and adds a todo over the daemon RPC. It seeds two saved
memories and a synthetic human request naming the worker's folder in the run's
database. The Copilot CLI fixture captures the worker's first `session.send`
request verbatim at `$PROOF`. The daemon and fixture start without a provider key.

Require one dispatch marker, one matching memory, and one structured memory lookup
event. Require zero unrelated memories, memory read hints, fixture requests with
a provider key, stored provider credentials, and live proof processes after
shutdown. The wrapper removes the run directory and must exit zero. For a merge
gate, run again on the merged tree and record the commit and the proof counts.
