# Neo reads Codex plan usage here and on an attached daemon

Run on two free ports (never 8399), on a Mac with the Codex or ChatGPT app installed:

```bash
bash .claude/skills/verify/codex-plan-usage.sh 9341 9342
```

The script starts two isolated daemons, attaches A to B, and calls `work.adapters`
and `neo.model.rank` on A. Each daemon's Codex app server is a fixture on a socket in
a disposable home. No turn, real login or provider key is used. It ends with `PASS`
and removes its data.

End state:
- Without `usage: true` no usage appears.
- A's plan has only a 7-day window, sent as the primary one: it shows as weekly 73
  percent, and the reason says Codex reports no 5-hour window for this plan.
- `daemon: "b"` shows 5-hour 42 and weekly 17, although B lists the 7-day window first.
- `neo.model.rank` names those figures for both lines.
- Each Codex is asked once; repeated reads use the five-minute cache.
- After A restarts with Codex signed out, both figures are `unknown`.
- The account and email appear in no reply or log.

This proves the contract, not the installed app. For that, open the signed-in Codex
app and add `live`:

```bash
bash .claude/skills/verify/codex-plan-usage.sh 9341 9342 live
```

Both daemons then read the real figures. The fixture stays in between and passes on
only the rate-limit read, so the daemons cannot see or touch real threads. It prints
percentages only.
