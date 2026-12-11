# Neo links leave Remote Control off until someone opens them

Use the isolated daemon wrapper from `SKILL.md`. This journey drives the real
MCP operations with synthetic Claude Desktop status and activation replies.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-links-stay-off.ts
```

Publish a reply that links one worker and open a card that links another.
Publish the reply again. Wait two seconds and read both sources with
`neo.session.link`. Expect `off`, no URL and zero Remote Control requests.
Call `neo.session.follow` for the first worker. Expect one request, the
confirmed HTTPS link, and the other worker still `off`.
An old answer route with a saved bridge URL must also read back without it.

The wrapper must exit zero. Keep `observed.json` and the printed counts.
The synthetic Desktop boundary covers daemon behavior without launching a live
Desktop app or connecting a phone.
