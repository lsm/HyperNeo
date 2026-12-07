# A Claude usage limit marks driver health until the reset

Read shared `SKILL.md`. Run from the repo root with a free port:

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/claude-usage-limit.ts 8731
```

The helper owns a real isolated daemon, RPC client, Unix peer and fake `claude`
and `ps` executables (the same fixture as `claude-desktop-held-retry.md`, with
fault `usage-limit`). No model, real credentials, Desktop state or GUI is used.
Allow about one minute for the production confirmation window.

Pass, in `proof.log` and `observed.json`:

- `work.adapters` shows no limit on `claude-desktop` or `claude-code` at first.
- `work.send` to the Desktop session is refused when the relay prints
  "You've hit your weekly limit · resets <h> (America/New_York)", where `<h>`
  is the New York hour two hours from now: reason `usage_limited`, detail that
  text, and `retryAt` the next such hour in New York.
- `work.adapters` then shows both drivers `unavailable`, reason that text, and
  `limitedUntil` equal to `retryAt`.
- After a synthetic API-error turn ("You've hit your session limit · resets
  <h> (Asia/Kolkata)", six hours ahead, `isApiErrorMessage`, `error:
  rate_limit`) lands in the transcript, `work.status` succeeds and both drivers
  move to that later reset. An earlier reset never shortens a recorded limit.
- While limited, a second `work.send` and a `neo.session.archive` of the same
  session are both refused `usage_limited` with that later reset as
  `retryAt`, and the fake `claude` logs no new relay in
  `native-events.jsonl`.

It does not resume work at the reset.
