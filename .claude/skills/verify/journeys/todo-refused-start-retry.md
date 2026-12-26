# Retry a todo whose start was refused

Use the shared metadata-only setup in SKILL.md with the pinned Bun on PATH and an
absolute, fresh evidence directory.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-refused-start-retry.ts
```

An isolated daemon routes a todo with effort `medium` to a provider whose OXAP
engine takes no thinking level. The production driver admits the start; no hub is
installed, so it refuses to create the session.

Pass, in `proof.log` and `todo-refused-start-retry.json`:

- Every start sends effort `off`. The refusal names the missing hub, not the
  thinking level.
- The refused todo is not marked uncertain, and `neo.todo.continue` starts it again.
- A stored uncertain start is still refused without a second start. The same call
  with `noSession: true` starts it exactly once.

The successful starts use a synthetic worker reply. No provider, hub or model runs.
On the code before this change the first check fails with `OXAP DeepSeek does not
take a thinking level` and an uncertain start.
