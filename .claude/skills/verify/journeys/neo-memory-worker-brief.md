**A new worker starts with saved memories that match its todo.**

Build web from the checkout and run the resource check as described in SKILL.md.
Choose two free ports and a persistent absolute output directory outside the runs.

```sh
status=0
for probe in a b; do
  VERIFY_MOCK_PORT=9342 .claude/skills/verify/with-run.sh bash -c \
    'bash .claude/skills/verify/neo-memory-worker-brief.sh 9341 "$RUN" "$1" "$2"' \
    bash "$PROOF/$probe.jsonl" "$probe" || status=1
done
exit "$status"
```

Each run opens Neo, seeds an unstarted todo, saved memories and a synthetic human
request naming the worker's folder, then assigns the worker with `neo.todo.edit`
over the daemon RPC. The Copilot CLI fixture
captures the worker's first `session.send` request in the output directory. The
daemon and fixture start without a provider key.

Probe A asks for review of the relay design and must include its saved memory.
Probe B asks the worker to copy the nonsense line and must omit the memory block
even though the todo mentions a memory brief. Require one dispatch marker, the
probe instruction, one structured memory lookup event, and zero unrelated
memories in each run. Also require zero memory read hints, fixture requests with
a provider key, stored provider credentials, and live proof processes after
shutdown. Each wrapper removes its run directory and must exit zero. For a
merge gate, run again on the merged tree and record the commit and counts.
