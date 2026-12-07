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
at desktop and phone widths. Chat recording, retirement and replacement each
leave the card open. Approve records the button answer and retains the exact
action and records that execution is unavailable. The answer route stays
pending and the host receives only the scoped window reads. A second relay
checks that the daemon supplies Chinese wording and buttons. Target crop,
the real Desktop GUI and dispatch have separate verification.

Keep the wrapper exit status, `observed.json`, `cleanup.json` and the web
screenshots.
