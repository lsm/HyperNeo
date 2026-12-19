# Approve a delete and its exact confirmation

Use an isolated daemon and the synthetic Desktop socket. No model or native
input is involved. Use a short temporary path for the socket.

```sh
VERIFY_PROOF_PREFIX=d- bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --delete-dialog
```

Check the relayed item, wording and buttons. An approval without the second
confirmation leaves the card open with zero clicks. A confirmed answer and a
replay produce two confirmed clicks and two audit entries on one card.

The verbose read counts visited nodes, including nodes missing from the
published rows. A web-table row, an unnamed group holding the item text and
the button, confirms like a named row; if that text changes after DELETE,
the confirmation is refused. A gap, an existing dialog or an
ambiguous item makes report refuse with `delete_row_unverified`; the worker's
resubmission without `confirm` leaves a single-click card. Rename the approved row under the same button before
DELETE or its stale retry. Neither case confirms any input. After DELETE, a replaced row, different wording or an
incomplete tree must stop at one confirmed click. The fixture advances the
monotonic clock at the read and queue boundaries. Only the first click may
retry a stale revision. A host queue that consumes the last 100 ms must
refuse the second click. The Desktop fixture also holds the worker slot in
`test_approved_click_expires_behind_busy_worker` with a fake driver. Read each outcome through the matter RPC. A lost
confirmation reply tells the human to check the app.

Keep the wrapper exit status, proof log, observed.json and cleanup.json.
