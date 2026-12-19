# Neo compacts mid-turn only at the hard limit

Neo's Claude query compacts mid-turn only at its hard limit, 250K unless the model
has its own saved limit. Every new Codex worker thread uses 300K. Both are capped
by the model window. Neo has no compaction
percentage ([no Neo percentage](neo-no-compact-percentage.md)); a stored
session percentage cannot cap a 1M window at 100K or scale an already reduced
window again. Ordinary chats keep their own `autoCompactPercent`.

Claude: run the [SDK auto-compaction journey](sdk-auto-compaction.md). The 1M
Neo case stores 10%, survives 240K and compacts above 250K; the debug log names
only threshold 250000. The 200K Neo and `side` cases compact at the native 167K.

For live SDK readback, set `VERIFY_CLAUDE` to the pinned native executable and run:

```bash
bash .claude/skills/verify/proof-run.sh /tmp/neo-active-model-compact-fresh \
  .claude/skills/verify/neo-active-model-compact.ts
```

The 1M Opus 5.5 query reports 250,000 tokens. A synthetic Opus turn ending at
190,000 input tokens compacts once at the 150,000 soft threshold, then a compact
boundary follows. A 1M Sonnet fallback also reports 250,000, including after a
switch back through its `sonnet` alias. Read `neo-active-model-compact.json`
and `run-status.json`.

Turn end: the daemon's turn-end and post-switch context checks read Neo's model
info without the stored percentage, so a stored 10% on 1M reports the SDK's 250000
threshold while an ordinary chat at 10% reports 100000
(`neo-auto-compact-context.test.ts`).

Model switch: a live switch keeps the query only when the window, and so the
limit, is the same. A different window restarts the query, which rebuilds the
limit (`model-switch-handler.test.ts`).

Codex: run the [Codex start journey](codex-start-turn-id.md). Its Desktop IPC and
shared app-server starts must each send `thread/start` with
`config.model_auto_compact_token_limit` 300000.
