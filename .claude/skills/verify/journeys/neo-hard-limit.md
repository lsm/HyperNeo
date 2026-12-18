# Neo compacts mid-turn only at the hard limit

Neo's Claude query and every new Codex worker thread compact mid-turn only at
the 300K hard limit, capped by the model window. A saved Neo percentage no
longer sets Neo's SDK threshold, so a 10% preference cannot cap a 1M window at
100K or scale an already reduced window again. Ordinary chats keep their own
`autoCompactPercent`.

Claude: run the [SDK auto-compaction journey](sdk-auto-compaction.md). The 1M
Neo case saves 10%, survives 290K and compacts above 300K; the debug log names
only threshold 300000. The 200K Neo and `side` cases compact at the native 167K.
The [percentage RPC proof](neo-auto-compact-percentage.md) opens Neo with a
saved 70% and requires a built SDK window of 333000 (hard limit plus the 33K
reserve) with no `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; the ordinary session still
builds 733000. The live `neo-active-model-compact.ts` helper in that journey reads
300000 from the real SDK for a saved 35% and an explicit 42% fallback.

Turn end: the daemon's turn-end and post-switch context checks read Neo's model
info without the stored percentage, so a saved 10% on 1M reports the SDK's 300000
threshold while an ordinary chat at 10% reports 100000
(`neo-auto-compact-context.test.ts`).

Model switch: a live switch keeps the query only when the window, and so the
limit, is the same. A different window restarts the query, which rebuilds the
limit (`model-switch-handler.test.ts`).

Codex: run the [Codex start journey](codex-start-turn-id.md). Its Desktop IPC and
shared app-server starts must each send `thread/start` with
`config.model_auto_compact_token_limit` 300000.
