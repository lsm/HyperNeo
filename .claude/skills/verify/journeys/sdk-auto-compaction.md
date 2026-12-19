# SDK compaction continues the active turn

Use the shared isolated RPC-proof setup in SKILL.md. Run from a worktree:

```bash
bash .claude/skills/verify/sdk-auto-compaction.sh /tmp/hyperneo-sdk-compact-fresh
```

The helper runs a real daemon, real Agent SDK and an ephemeral loopback model,
for an ordinary session, Neo, the configured/native Opus 1M cases and a 1M Neo with a saved 10%. Only the
model catalog is seeded with synthetic 200K/1M capability metadata; SDK context
usage and compaction are real.
It uses NODE_ENV=test, fresh HOME/data/DB/SDK config, synthetic provider registration
and no real keys. It owns its daemon, SDK children and model server and closes them
in finally. No live daemon, port 8399 or real database is used.

The fake model requests two real Read tool calls, reporting usage below and then
above a configured 60% context threshold (90% for Opus). The second response is held past the
old daemon's usage-cache interval; four human inputs queue during that call.
The mock picks each turn from the tool results the request already carries, not
from arrival order, so an extra model request before the session's first turn
cannot shift the held call. The `side` case sends one such request first. The
mock recognizes the SDK’s summary prompt even when the request still lists
Read. It returns a tagged summary. The SDK must emit an automatic
compact_boundary and finish the same task. Both
tool receipts must succeed, with no user-rejected tool result. Each human input
must retain one consumed durable row under its original id, and all four queued
markers must reach an actual model request without another send or restart.

Neo compacts mid-turn only at its 250K hard limit, capped by the model window, so
the 200K Neo and `side` cases cross the native 167K threshold at 190K. The 1M Neo
case saves a 10% preference, first reports 240K, above the 100K a percentage would
give and below the hard limit, then reports 260K. The SDK debug log must name only
threshold 250000.

The daemon and worker cases cover explicit compaction. In the daemon case,
disable SDK auto-compaction and report usage above the configured daemon budget.
In the worker case, complete one turn below budget and call the HyperNeo worker
compaction adapter on the idle session. Hold the model's summary response while
a follow-up is sent via RPC. Read history while the response is held to confirm
it has no manual compact boundary. Release the response after subscribing to
the session's SDK message deltas. Wait for both the manual boundary delta and
the follow-up model request before reading history again. Each case must send
the 2,000-token guidance to the model and record exactly one manual boundary.
The loopback model returns a fixed summary, so the run measures delivery of
the guidance and the boundary.

Evidence: evidence/sdk-auto-compaction-{ordinary,neo,side,opus1m,opus-native,neo1m,daemon,worker}.json contains actual model requests, tool
receipts, SDK messages, built compaction settings and durable input rows;
evidence/sdk-debug-<case>.log holds each SDK debug log. sdk.log
contains the run result; the JSON names the isolated run and SDK debug log.
This is an SDK/RPC user-surface proof, not a browser check or a real-provider test.

The native Opus case follows Claude Code's reported default. Claude Code 2.1.337
reported a 400K auto-compact window with a 367K threshold. Older versions can
report a 1M window with a 967K threshold. The fixture crosses the reported
threshold while the configured 1M cases still exercise HyperNeo's overrides.
Official references: [automatic compaction](https://code.claude.com/docs/en/agent-sdk/agent-loop#automatic-compaction),
[environment variables](https://code.claude.com/docs/en/env-vars),
[window configuration](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window).
The installed SDK's `sdk.d.ts` documents `precomputeCompactionEnabled`.
The proof records the existing 153K window and a real 120K auto-compact threshold
at 60%. When that window already carries the percentage, the daemon sends no SDK
percentage, which would apply it again; a Kimi window other than K3 is the raw
context window, so it still gets the percentage. The threshold
`getContextUsage` reports ignores the SDK percentage, so read the debug log's
threshold instead. The web docs do not explicitly promise
that compaction never rejects a tool; the observed successful receipts prove that
behavior for this pinned SDK and fixture.
