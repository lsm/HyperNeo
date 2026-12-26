# Adding a PR link keeps the worker's done reply

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-pinned-link-reply.ts
```

The helper starts an isolated daemon with one doing todo whose pull request is merged
and whose doer is a local session, with a fake `gh`. The daemon asks what remains and
the doer answers that nothing does. Neo then adds a second, still open pull request
with `neo.todo.edit addUrls`, which rewrites the done-when line. When it merges, the
todo closes with the recorded result and the doer is not asked again.

The doer role is a fixture and the job processor is stopped, so no model turn runs.
