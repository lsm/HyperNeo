# Embedded web assets from the compiled CLI

Start with the production CLI and web distribution from the same checkout.
Use the shared isolation wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/compiled-web-assets.ts "$COMPILED_CLI" "$WEB_DIST"
```

The daemon listens on an ephemeral loopback port. Expect the HTML entry and all
its linked assets to load. JavaScript and CSS should have their original media
types and cache headers. GET bodies must match the built web files byte for byte.
HEAD must return the same media and cache headers without a body. The daemon
should exit cleanly. Keep `compiled-web-assets.json` and the exit record.
