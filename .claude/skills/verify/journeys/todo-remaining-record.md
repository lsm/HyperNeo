# Record a doer's remaining work

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-remaining-record.ts
```

The helper starts an isolated daemon with one ask and two todos that share a doer
session. Through the registered `message.send` operation, it checks that `remaining`
on a report that is not `kind: done` is refused, and that a report from another
session records nothing. It then checks that the doer's report is stored in
`remaining_json` on the named todo only. The doer role is a fixture. No model turn
runs. Keep `observed.json`, `proof.log` and the wrapper exit status.
