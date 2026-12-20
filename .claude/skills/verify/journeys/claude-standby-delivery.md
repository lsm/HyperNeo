# Send to a standby Claude Desktop worker

Use the isolated setup in SKILL.md with a fresh evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/standby" \
  .claude/skills/verify/claude-owner-delivery.ts worker
```

The daemon receives five synthetic `work.send` calls over RPC. Check the proof
log, observed frames and native events. Idle and busy Desktop owners each get
one inbox frame. With only a standby registration, the worker resumes once
and records one input. A follow-up reaches the running CLI alongside the spare.
Two active owners refuse delivery without another frame.
