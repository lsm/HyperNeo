# Desktop picks a helper without opening the real app

From the repository root, run:

```bash
bun .claude/skills/verify/claude-desktop-helper-pick.ts
```

Expect exit 0 and a line per case showing open and live counts, action, pick
and briefs sent. An empty pool creates a helper. A saved helper reopens.
A fresh live helper wins over a newer compacted helper. With only the
compacted helper running at capacity, the same helper must acknowledge
one new brief without a launch. The check uses temporary records and
transcripts with synthetic Desktop processes and inbox delivery.
