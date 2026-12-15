# Identify the Desktop build behind a refused approval

Run with the pinned Bun and a fresh evidence directory.

```sh
VERIFY_PROOF_PREFIX=w bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --revision
```

The isolated daemon first runs the worker input journey. A synthetic Safari
host then returns a snapshot ID and a SAVE button without a tree revision.
The worker must see a warning on that read. A point request with a supplied
revision still fails when the independent read lacks one. Require the missing
field, Desktop version and commit, and an unknown driver for a host that
omits its driver version. For a driver error on token lookup, require the
target field and both reported versions.

Return a complete window and use its revision and point in the worker's
report. Relay it and read the open card over human RPC. Require five Safari
reads, two build lookups, two refusals, one open SAVE card, zero input calls
and wrapper exit code zero. No live account or app update is involved.
