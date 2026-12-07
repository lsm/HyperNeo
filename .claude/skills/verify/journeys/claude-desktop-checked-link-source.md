# Checked Claude Desktop link source on an attached daemon

Use the isolated daemon wrapper from `SKILL.md`.

```bash
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-checked-link-source.ts
```

The attached peer continually advertises a stale status URL. A plain read must
return only the state. Two follows must send separate requests to the owner.
The first returns the confirmed URL. The second has no URL after the owner
reports `connecting`. A duplicate recovery registration must send only one
retry and return the confirmed URL once the owner recovers.

Keep `observed.json` and a zero wrapper exit code. This journey exercises the
source reader and retry scheduler through the real daemon operation router with
a synthetic peer. For the existing publication and card paths, also run
[the warmup journey](claude-desktop-link-warmup.md).
