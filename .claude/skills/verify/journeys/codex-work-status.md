# Codex work status from live facts

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper needs
no model, provider or Codex app.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-work-status.ts
```

A synthetic Codex app-server lists one loaded thread whose rollout has an open
turn, and holds the observer's first `thread/resume`. Over `operation.invoke`
the daemon must:

- refuse `work.status` with `busy` while the resume is held, and list the
  thread as `running` in `work.find`;
- read `needs_you` once the resume settles a waiting turn, with `work.find`
  showing `needs_you` and a `lastActivityAt` above the thread time, and
  `waitingFor` the generic "Codex is waiting for you in the app.";
- show a command approval the app-server then asks as `waitingFor`
  (`Approve command: ...`, cut to 200 characters), and the generic text again
  after `serverRequest/resolved`;
- read `running` after the wait clears;
- read `done` once the turn completes, though the rollout still shows it open.

`codex-work-status.json` records every read and the app-server traffic.
Without the status stages the first `busy` check fails.
