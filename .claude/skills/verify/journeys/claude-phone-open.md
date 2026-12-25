# Open a Claude Desktop session from a phone

Run the isolated daemon with a synthetic Claude CLI and process registration.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/claude-phone-open.ts
```

The proof sends three `neo.session.follow` calls over WebSocket. For an active
Desktop process without a verified link, Open asks the Desktop helper; the fake
CLI cannot start one, so Open must say why and start no copy. Once only an idle spare remains, Open should resume the same
session in the background. Another Open should reuse the verified link.
Check `observed.json` for one background launch.

This checks the daemon boundary. For a device check, tap Open on a stopped
session from a phone and confirm that Claude shows the expected conversation.
