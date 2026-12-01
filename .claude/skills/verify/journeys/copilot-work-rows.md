# Copilot work writes work_sessions rows

A Copilot worker this daemon owns writes its `work_sessions` row on each SDK
state change. Copilot Desktop sessions join the 60 s work session sync through
`sessions()`, mapped from the App's running, interrupted and archived flags.

Run on a verification host with the pinned Bun, a free port other than 8399
and a fresh absolute evidence directory:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/new-evidence \
  .claude/skills/verify/copilot-work-rows.ts 9387
```

The script seeds a synthetic Copilot Desktop database with one interrupted and
one archived session, uses the framed-protocol SDK fixture as the CLI, starts
the real daemon and runs `work.start` for a CLI worker with a model and effort.

Pass: the owned row reaches `done` before any `work.status` call, with its
title; the Desktop rows read `stopped` and archived `done`; every row has its
own `change_seq`. It prints the observed owned statuses and ends with `PASS:`.
