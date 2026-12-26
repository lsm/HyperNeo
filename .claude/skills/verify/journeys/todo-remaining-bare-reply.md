# A done reply without `remaining` does not leave the todo waiting

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-remaining-bare-reply.ts
```

The helper starts an isolated daemon with one doing todo whose evidence check passes
and whose doer is a local session. After the daemon asks what remains, the doer
answers through the `report` tool with `kind: done` and no `remaining`:

- another session's `done` changes nothing;
- the next check asks once more and says the reply had no `remaining`;
- a second such reply, even one sent while the question is still being delivered,
  blocks the todo with `remaining_unanswered` and tells Neo once;
- a later answer with `remaining` still continues or closes the todo, also when it
  arrives during delivery, and the todo keeps its result.

The doer role is a fixture and the job processor is stopped, so no model turn runs.
