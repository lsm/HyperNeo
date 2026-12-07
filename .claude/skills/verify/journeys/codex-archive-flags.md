# Reconcile older Codex archive flags

The work-session sync checks previously indexed open Codex threads even when
their native archives are older than the 500 recent archived threads.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/codex-archive-flags.ts verify
```

The isolated daemon runs the registered adapter sync on a synthetic native
store. The evidence records 500 recent archives and the newly corrected
older row. An unmatched cached row stays open and an old archive absent from
the index stays absent. A second sync preserves the corrected row's change
position. The native store retains its original checksum.
