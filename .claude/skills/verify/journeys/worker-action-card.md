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
at desktop and phone widths. The window title, recipient and field value are
visible, and the transcript is absent. Chat recording, retirement and
replacement each leave the card open.

Approve triggers a fresh window read and dispatches the exact displayed text
to the matched target once. The synthetic host shifts the target's walk
position and inserts a transcript row between staging and approval. The
effect uses the new token, revision and read session, and the audit entry
names the card. Neo receives one wake after the effect has an outcome.
A changed recipient or draft, a changed or ambiguous target,
a truncated read, another app, withdrawn consent and a stalled host each
spend the card without an effect. The stalled host delays its read reply by
eight seconds. The approval returns before that reply on a shared
five-second budget for the read and the effect. Restoring the
original conditions and running the delivery sweep leaves the effects count
at one. A separate relay preserves Chinese wording and buttons.

Use `--dispatch` in place of `--card` for the same daemon proof with an
RPC button answer and no browser. The host is synthetic in both cases.

Keep the wrapper exit status, `observed.json`, `cleanup.json` and the web
screenshots.
