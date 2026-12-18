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
Two action cards created while the page is open post one
`plugin:approval|notify` call each, titled `Approve: <summary>` and carrying
that card's ID. Focusing the window alone opens nothing. The Desktop host
runs `window.__hyperneoOpenApprovalCard(<card ID>)` when a banner is clicked.
Calling it with the first card's ID opens that card, not the later one: it
takes focus, carries the reply ring and sits in view.

Keep the wrapper exit status, `proof.log` and `banner-opened-card.png`.

Not covered: the native banner itself. On a Desktop build, unfocus the
window, have a worker raise two action cards, check both banners, click the
first one and see its own card open.
