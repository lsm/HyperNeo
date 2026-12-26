# A done reply without `remaining` does not leave the todo waiting

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-remaining-bare-reply.ts
```

The helper starts an isolated daemon with one doing todo whose evidence check passes
and whose doer is a local session. After the daemon asks what remains, the doer
answers through the `report` tool with `kind: done` and no `remaining`:

- a question or follow-up interrupted by a restart before delivery is sent again,
  with the same text;
- another session's `done` changes nothing;
- a `done` with `harder` and no `remaining` counts as such a reply;
- the next check asks once more and says the reply had no `remaining`, and the first
  reply does not count against that second question, even in the same millisecond;
- a second such reply blocks the todo with `remaining_unanswered` and tells Neo once;
- `neo.todo.continue` resumes it, and the next check does not block it again;
- a later answer with `remaining` still continues or closes the todo, also when it
  arrives between the daemon's decision and the delivery, and the todo keeps its result.

The doer role is a fixture and the job processor is stopped, so no model turn runs.
