# Show the exact desktop action on a button-only card

Use the isolated RPC setup in SKILL.md with the built web bundle, Playwright
in `NODE_PATH` and `VERIFY_BROWSER` set if needed. This journey uses a
synthetic Desktop socket peer and no provider or model ports.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --card
```

A worker proposes `type_text` with spaces and literal Markdown and HTML in
its payload, while the summary names a different value. Neo relays it with a
different heading and options. The human reads the daemon's heading and two
buttons, and sees the stored tool, target and unformatted text on the web card
at desktop and phone widths. Both show one Reply in chat control. The window title, recipient and field value are
visible, and the transcript is absent. Chat recording, retirement and
replacement each leave the card open.

Approve triggers a fresh window read and dispatches the exact displayed text
to the matched target once. The synthetic host shifts the target's walk
position and inserts a transcript row between staging and approval. The
effect uses the new token, revision and read session, and the audit entry
names the card. Neo receives one wake after the effect has an outcome.
A changed recipient or draft, a changed or ambiguous target,
a truncated read, a read from an older driver without `walk_order`, another
app, withdrawn consent and a stalled host each spend the card without an
effect. An incomplete read names its limit: `context_incomplete: node_budget`
or `context_incomplete: unreadable walk_order`. The stalled host delays its read reply by
eight seconds. The approval returns before that reply on a shared
five-second budget for the read and the effect. Restoring the
original conditions and running the delivery sweep leaves the effects count
at one. A separate relay preserves Chinese wording and buttons.

Use `--dispatch` in place of `--card` for the same daemon proof with an
RPC button answer and no browser. The host is synthetic in both cases.

Keep the wrapper exit status, `observed.json`, `cleanup.json` and the web
screenshots.

## Host input before and after approval

Build the embedded host fixture as in
[Desktop driver private channel](desktop-driver-private-channel.md). Send
worker input through the actual host control socket with a synthetic driver:

```sh
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_only_an_input_that_pays_needs_a_card \
  WorkerDrivers.test_a_click_beside_a_control_is_refused_after_a_frame
```

The host refuses a localized button by point and token, Space on the button,
Return on a sensitive default button or in a draft field (including a modified
key), and typing a line break. An ordinary link, single-line typing,
`set_value` with multiple lines, and Return in search and address fields
dispatch. Approved point and Return inputs dispatch through the same socket.
The fixture supplies the AX observations and captures dispatch receipts. It
sends no GUI input. Keep the log and exit status alongside the card evidence.

For the native check, use an idle, unlocked Mac with Firefox, the signing
identity and the pinned driver archive from the private-channel journey.
Run the signed fixture from the [desktop delivery journey](desktop-delivery-mode.md)
with `--action-guard` as its last argument. It opens a temporary Firefox
profile on a loopback page. Inspect the screenshots before input, after the
host refuses the button and the two Return calls, and after an approved
Return. The visible counter must read 0, 0, then 1.
