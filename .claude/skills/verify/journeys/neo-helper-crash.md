# A crash does not lose what Neo's helper was working on

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-helper-crash.ts
```

The script starts a daemon in a child process with one stalled and one failed
todo that Neo was already told about once. The daemon's registered sweep hands
both to a helper. The script then sets both todos back to work, opens a card on
one, kills the daemon with `SIGKILL` and opens the same database on a second
daemon.

Check the wrapper exit code and `neo-helper-crash.json`:

- before the crash, both items are stored rows marked as handed out once;
- after it, two sweeps send both items once, to one fresh helper, and Neo gets
  no line about them. Each line says that a helper had it, though neither todo
  looks stuck any more and one has an open card;
- when that helper finishes without reporting, the next sweep sends both items
  once to Neo under P3, each saying a helper had it; both rows close and a
  later sweep sends nothing.

The crash also gives Neo a delivery-failure notice for the old helper's brief;
the proof leaves it out of its checks.

No model runs: the todo changes and the second helper's finished turn are
synthetic.
