# New Neo links warm Remote Control in the background

Use the isolated daemon wrapper from `SKILL.md`. This journey drives the real
MCP operations with synthetic Claude Desktop status and activation replies.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-link-warmup.ts
```

Hold both Remote Control requests. Publishing the reply and opening the source
card must both succeed while activation is held. A duplicate publish should
leave just one activation request for that worker. Release the requests and
read both sources with `neo.session.link`. Expect `on` and `refused` with no
URL. Call `neo.session.follow` for the publication and expect a fresh owner
request and the confirmed HTTPS link.
An old answer route with a saved bridge URL must also read back without it.

The wrapper must exit zero. Keep `observed.json` and the printed counts.
The synthetic Desktop boundary covers daemon behavior without launching a live
Desktop app or connecting a phone.
