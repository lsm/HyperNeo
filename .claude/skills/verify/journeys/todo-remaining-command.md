# A command worker says what remains with `hyperneo send`

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-remaining-command.ts
```

The helper starts an isolated daemon with one doing todo whose doer is a Claude
Desktop session, then closes it through Neo's `neo.todo.edit {done: 'met'}`. It
checks that the queued question names `hyperneo send --remaining`, that the real
CLI refuses invalid values through the daemon's session socket, that an item with
an apostrophe written as `\u0027` survives a real shell, and that running
the asked command lets the next close finish the todo. The doer role is a
fixture and no model turn runs. Keep `observed.json`, `proof.log` and the
wrapper exit status.
