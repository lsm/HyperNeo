# Record the sites on a desktop proposal

Use the isolated daemon on macOS, where Safari resolves by bundle id. Neo
proposes through the operations MCP door and the human answers over RPC. No
model, key or Desktop host is used. The browser half needs Playwright on
`NODE_PATH` and a Chromium in `VERIFY_BROWSER`, and a built web bundle.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-proposal-sites.ts
```

Neo proposes Safari with two HTTPS origins. Expect the card to read
"🖥 Safari (https://shop.example, https://pay.example), 1Password." in the
desktop and phone views. The same proposal with the sites in another order
returns the same card. A retry with other sites, without sites, or without any
desktop scope gets `desktop_apps_need_new_card`. Sites without a browser get
`desktop_sites_need_browser`, and a path instead of an origin is invalid input.
After the human's yes, the matter's Safari entry keeps both sites, and the
reply to a plain retry shows them. A retry that gives only sites then gets
`desktop_apps_need_new_card`.

Pass `--before` on a tree without this change to capture the old card: the
sites are dropped and the card names only the apps.
