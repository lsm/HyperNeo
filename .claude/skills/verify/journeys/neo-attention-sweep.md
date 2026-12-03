# The sweep lists every todo only Neo can move (Wire)

Use shared isolation and cleanup in `../SKILL.md`. This proof boots one fresh
synthetic daemon on an ephemeral loopback port with the job processor stopped,
so no model, provider, browser or external HTTP is used.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-sweep.ts
```

The helper seeds one open ask on a synthetic Neo session and runs the real
pack sweep (`NeoService.sweepPacks`) twice at each time, with a controlled
clock. Observe `neo-attention-sweep.json` and the mailbox queue it reads:

- a failed todo with an idle worker and no card is one line, "it failed", on
  one "Steps waiting on your next move" list, with no per-step wake; the
  unchanged list returns an hour later;
- a failed todo under an open card, a todo with a start target, and a todo
  waiting on an unfinished prerequisite are not on the list;
- once the failed todo is done it leaves the list;
- a finished todo marked `producesFollowUp` with nothing after it is still
  its own `todo.follow_up_missing` wake;
- a worker recorded as running is now stopped, so a refresh followed by two
  sweeps puts each environment- and check-blocked todo on one list. A held
  todo with the same worker is not on it.

This does not show the list being consumed by a model turn, the pack `waiting`
answer on a real pull request, or status from an external driver.
