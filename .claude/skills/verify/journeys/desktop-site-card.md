# Add a site with a site card

Use the isolated daemon. A worker reports over the session door and Neo relays
the card through the operations MCP door. No model, key or Desktop host is used.
The browser half needs Playwright on `NODE_PATH`, a Chromium in
`VERIFY_BROWSER` and a built web bundle passed as `--dist=<dir>`.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-site-card.ts --dist="$WEB_DIST"
```

The matter lists Chrome with `https://shop.example`. A worker question whose
`site` names a browser the matter does not list gets `site_needs_browser`, a
listed origin gets `site_listed`, a path instead of an origin is invalid
input, and an action and a site in one report get `site_with_action`; no card
opens. For a valid request Neo is told to relay it, because only
the human's button adds a site. It becomes a card that reads "Add a site ·
Google Chrome", the origin and the worker's reason, whatever text Neo relays. A
chat reply gets `button_required` and leaves the sites alone. After the human
presses Approve in the web card, Chrome lists both origins.

Pass `--before` on a tree without this change: the worker can only ask a plain
question, Neo's text is the card, and Approve leaves Chrome with one site.
