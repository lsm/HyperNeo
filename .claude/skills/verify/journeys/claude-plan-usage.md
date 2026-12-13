# Neo reads Claude plan usage here and on an attached daemon

Run on two free ports (never 8399):

```bash
bash .claude/skills/verify/claude-plan-usage.sh 9321 9322
```

The script starts two isolated daemons, attaches A to B, and calls `work.adapters`
on A. Each daemon's `claude` is a fixture that answers `auth status --json` and the
`get_usage` control request from a synthetic plan. No model turn, real login or
provider key is used. It ends with `PASS` and removes its data.

Each disposable home also holds a synthetic stored token, and credential discovery
is on, so the daemon copies that token into its own environment as a real one does.
Like the installed CLI, the fixture then answers `oauth_token` if it receives it.

End state:
- The copied token never reaches the CLI: both drivers keep their figures.
- Without `usage: true` no usage appears and no `claude` process is asked.
- A's plan has no 5-hour window: both drivers show `unknown` beside weekly 40.
- `daemon: "b"` shows B's 5-hour 72 and weekly 63.
- With no pack setting saved, `model-routing` is on: `neo.model.rank` over a
  `claude-code` line on each machine lists this one first. B's week alone would
  lead (37 percent left for 1.6 days), but its 5-hour window, 28 percent left
  for about 2.4 hours, is the tighter pace and scores.
- A saved route whose line names `daemon: "local"` puts this machine first, and a
  saved `never` rule naming it leaves only B.
- Once B's newest Desktop session belongs to another organization, `claude-desktop`
  turns `unknown` and `claude-code` keeps its figures.
- Each CLI is asked for usage once; repeated reads use the five-minute cache.
- The login's email and organization appear in no reply or log.

This proves the contract, not the installed client. For that, use this machine's
signed-in `claude`:

```bash
bash .claude/skills/verify/claude-plan-usage-live.sh 9321
```

It runs one isolated daemon whose `claude` is the installed CLI on your own home;
the daemon keeps a disposable home with a synthetic stored token, and reads your
Claude Desktop session folder through a link. It prints percentages only, and ends
with `PASS` when both drivers give a weekly figure and a token-only login stays
unknown. It makes no model turn. Claude returns no 5-hour window for some accounts;
that figure is then `unknown`, so use a login that has one to see both.
