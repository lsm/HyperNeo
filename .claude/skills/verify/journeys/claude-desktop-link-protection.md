# Neo session links protect Remote Control from idle shutoff

Use the isolated setup in `SKILL.md`. This daemon journey uses a synthetic
Claude Desktop CLI and needs no provider or HTTP mock.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-link-protection.ts
```

Publish linked workers and open source cards through Neo's MCP door. Run the
idle sweep at the recorded fixture time, then read the resulting Remote Control
state through `work.status`. Expect two workers kept on and four turned off.
A publication at 59 minutes protects its worker. An open card still protects
at 119 minutes. At 60 and 120 minutes respectively, the normal sweep applies.
A closed card and an unlinked worker are eligible for the normal sweep.

Keep `observed.json`, `native-events.jsonl` and the wrapper exit status. The
synthetic Desktop CLI records the requested changes without opening real apps or
establishing a phone connection.
