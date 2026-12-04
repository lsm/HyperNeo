# Per-session auto-compaction percentage

Neo's preference writes the ordinary `SessionConfig.autoCompactPercent` setting.
The active model's percentage takes precedence over the Neo default saved on the
primary model. If neither is set, the provider keeps its native threshold. Busy
sessions apply the pending value at idle. A model switch that changes the
percentage starts a fresh SDK query so it receives the new threshold.

For live SDK readback, set `VERIFY_CLAUDE` to the pinned native executable and run:

```bash
bash .claude/skills/verify/proof-run.sh /tmp/neo-active-model-compact-fresh \
  .claude/skills/verify/neo-active-model-compact.ts
```

The isolated daemon saves Neo's 35% default through authenticated RPC. The
1M Opus 5.5 query reports 350,000 tokens. Finish a synthetic Opus turn at
349,000 input tokens and require the turn-end decision log to report both
the effective and SDK thresholds at 350,000 with reason `below_threshold`.
A 1M Sonnet fallback without a percentage also reports 350,000 tokens. Switch
from the running primary to the same fallback using its `sonnet` alias after
giving its canonical model entry an explicit 42%. Require a fresh SDK query at
420,000 tokens. Both values must appear in
the startup log. Save 55% during a restart while the ordinary session config
still says 42%. Once the SDK is running at 550,000 tokens, switch to the model
configured for 42% before applying the pending session setting. The new SDK
must report 420,000. Read `neo-active-model-compact.json` and `run-status.json`.

Run the repeatable RPC proof and focused contracts from the worktree root:

```bash
bash .claude/skills/verify/neo-auto-compact-check.sh /tmp/hyperneo-compaction-fresh
```

Use a fresh absolute run directory. The wrapper starts from `env -i`,
`NODE_ENV=test`, its own HOME/data/DB and GitHub stub. The proof owns an ephemeral
loopback daemon, uses synthetic model metadata and makes no provider requests.
Its resources close in finally. No live daemon, credentials or real DB are used.

The RPC proof checks that Neo's preference and an ordinary session's setting
both defer a busy-session change until idle. With a 1M model and 70%, each has a
700K context budget and the same SDK window adjustment; no compaction is forced
at 699,999 tokens, and the threshold triggers at 700K. An ordinary session with
no override retains its default. Neo preferences still clamp 1 to 10 and 101 to
100, reject non-integers, preserve the setting across reopening, and expose the
same preference/snapshot API used by the Settings page in #8121.

The proof also checks that a busy session keeps its running model's percentage
until a pending switch lands. The new model takes its own setting, then the Neo
default if one was saved, then the provider default. The unit decision table is in
`tests/unit/1-core/operations/neo-model-preference.test.ts`.

Read `evidence/observed.json` and `evidence/rpc.log` for the actual RPC results,
and `evidence/unit.log` for the contracts. This proof checks the daemon boundary;
it does not claim a browser rendering check. Rerun the separate
[ordinary restart delivery journey](spent-admission-restart.md) after changing
session lifecycle behavior: both Neo and an ordinary session must preserve an
interrupted mid-turn human input and deliver four queued markers to the model
after one restart with no extra send or restart.

For mid-turn behavior, run the [SDK auto-compaction journey](sdk-auto-compaction.md).
The SDK compacts without the retired daemon interrupt/requeue budget check; this
percentage journey checks settings and idle deferral only.
