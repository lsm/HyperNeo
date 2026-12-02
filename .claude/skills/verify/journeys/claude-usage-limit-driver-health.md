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
  "You've hit your weekly limit · resets 8am (America/New_York)": reason
  `usage_limited`, detail that text, and `retryAt` the next 8am in New York.
- `work.adapters` then shows both drivers `unavailable`, reason that text, and
  `limitedUntil` equal to `retryAt`.
- After a synthetic API-error turn ("You've hit your session limit · resets
  11pm (Asia/Kolkata)", `isApiErrorMessage`, `error: rate_limit`) lands in the
  transcript, `work.status` succeeds and both drivers follow that limit.

It does not gate starts or sends while limited, or resume work at the reset.
