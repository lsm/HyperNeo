# Neo reads Claude plan usage here and on an attached daemon

Run on two free ports (never 8399):

```bash
bash .claude/skills/verify/claude-plan-usage.sh 9321 9322
```

The script starts two isolated daemons, attaches A to B, and calls `work.adapters`
on A. Each daemon's `claude` is a fixture that answers `auth status --json` and the
`get_usage` control request from a synthetic plan. No model turn, real login or
provider key is used. It ends with `PASS` and removes its data.

End state:
- Without `usage: true` no usage appears and no `claude` process is asked.
- A's plan has no 5-hour window: both drivers show `unknown` beside weekly 17.
- `daemon: "b"` shows B's 5-hour 72 and weekly 17.
- With no pack setting saved, `model-routing` is on: `neo.model.rank` over a
  `claude-code` line on
  each machine lists this one first although B was named first, and says B is
  behind because its 5-hour window is at 72 percent.
- Once B's newest Desktop session belongs to another organization, `claude-desktop`
  turns `unknown` and `claude-code` keeps its figures.
- Each CLI is asked for usage once; repeated reads use the five-minute cache.
- The login's email and organization appear in no reply or log.

This proves the contract, not the installed client. For that, read the real login
on an updated daemon with `work.adapters {"usage": true}` and compare with Claude's
own usage page.
