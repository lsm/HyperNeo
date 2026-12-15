# Recover an approval card after a Desktop update

Run with the pinned Bun and a fresh evidence directory.

```sh
VERIFY_PROOF_PREFIX=w bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --revision
```

The isolated daemon first runs the worker input journey. A synthetic Safari
host then returns a snapshot ID and a SAVE button without a tree revision.
The worker must see the Desktop update requirement on that read. A point request
with a supplied revision must still fail when the independent read lacks one. Switch the
fixture to the current driver response and use the new revision and point in
the worker's report. Relay it and read the open card over human RPC.

Require one warning, one incomplete refusal, four Safari reads, one open SAVE card, zero input
calls and wrapper exit code zero. This simulates a host upgrade. It does
not install Desktop or interact with a real account.
