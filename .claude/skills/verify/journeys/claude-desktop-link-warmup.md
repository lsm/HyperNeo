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
observe a background `work.status` confirmation before reading the successful
HTTPS link. The refused request should leave the card link marked as off.

The wrapper must exit zero. Keep `observed.json` and the printed counts.
The synthetic Desktop boundary covers daemon behavior without launching a live
Desktop app or connecting a phone.
