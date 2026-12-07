# Upgrade a database with saved thinking levels

Follow the shared Verify setup and run the metadata-only proof on a fresh
synthetic database.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/thinking-level-migration.ts
```

The helper creates synthetic legacy rows, then starts the upgraded daemon
against that database. Settings, the session and the live workflow expose
canonical values over authenticated WebSocket RPC, including the session's
saved Desktop Control fallback chain. Missing and null levels inherit.
Unknown levels become Off. Neo planners and targets preserve
unrecognized efforts, and native targets, stage preferences and runtime
receipts keep their stored strings.

Two runs pinned to the same valid legacy definition share one new backfill
version. The old payload stays available, a corrupt pin stays in place, and
hook reads still use the pinned workflow. The backfill includes the frozen
template and model pool. A second startup leaves the observed data unchanged.

Retain `observed.json`, `proof.log` and `run-status.json`. To verify picker
values in the browser, also run Default thinking sits beside the default model,
Fallback chain thinking and Neo thinking follows the model.

Run the same helper with `--first-space` on a fresh synthetic database with
historical GitHub tables and no Space rows. The first Space-enabled daemon must
start, return an empty list over `space.listWithTasks`, and keep the original
application timestamp for a historical migration.
