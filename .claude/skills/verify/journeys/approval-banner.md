# Post a Desktop banner for a new approval card

Use the isolated RPC setup in SKILL.md with the built web bundle, Playwright
in `NODE_PATH` and `VERIFY_BROWSER` set if needed. A synthetic Desktop socket
peer answers `clipboard_status`; no provider or model ports are used.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/approval-banner.ts
```

The browser page stubs the Desktop bridge and reports the window as not
focused. An action card already open when the page loads posts no banner.
A second action card created while the page is open posts exactly one
`plugin:notification|notify` call titled `Approve: <summary>`. Focusing the
window, as clicking the macOS banner does, opens that card: it takes focus,
carries the reply ring and sits in view.

Keep the wrapper exit status, `proof.log` and `banner-opened-card.png`.

Not covered: the native banner itself. On a Desktop build, unfocus the
window, have a worker raise an action card, check the banner text, click it
and see the same card open.
