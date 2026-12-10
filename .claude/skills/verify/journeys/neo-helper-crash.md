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
- after it, two sweeps send both items once, to one fresh helper. Each line says
  that a helper had it, though neither todo looks stuck any more and one has an
  open card;
- when that helper finishes, both rows are closed and the next sweep sends
  nothing.

No model runs: the todo changes and the second helper's finished turn are
synthetic.
