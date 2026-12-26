# Shared queries with a Space part

Message search, turn pages, inventory, session status and workspace ownership take
their Space part from the extension. Prove none takes over 250 ms, with Space on and
with Space off beside old Space rows. No provider, browser or daemon is needed.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/space-shared-query-cost.ts
```

It seeds 200,000 messages, 5,000 sessions, 20,000 tasks and 200 spaces, about 40
seconds in all, then takes the slowest of five runs. `proof.log` lists each query with
its answer, so a wrong answer shows as well as a slow one. With Space on, inventory
lists the Space kinds, `session status` is `terminal-task` and `workspace ownership`
is false. With Space off they are `session` only, `written` and true.

One line has no limit: a search whose words are in every message ranks all 200,000
and takes about 500 ms with or without Space. It runs in its own worker.

What a user sees in each state is in [Space-off boot](space-off-boot.md).
