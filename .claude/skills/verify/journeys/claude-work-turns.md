# Claude turns through work.turns

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper writes
a synthetic transcript under its disposable HOME and needs no model or provider.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-work-turns.ts
```

The real `work.turns` operation reads one turn from each of a Claude Code and
a Claude Desktop session.
A message queued during the turn is an input by its receipt id, a compaction
summary neither ends the turn nor counts as an input, a final message split over
two rows ends at the last row, and URLs come from tool output and the final
message. Usage counts the split message once, keeps the two models separate, and
reports incomplete usage when the turn launches an Agent. The returned cursor
reads nothing more. Evidence is `observed.json` and `proof.log`.
