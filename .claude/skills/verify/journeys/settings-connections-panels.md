## Settings: Providers, Connectors, Tools, Packs and Devices are single pages in one flat menu

Build the web bundle first (`cd packages/web && bun run build`). Launch per SKILL.md
on a free port (never 8399), with `NODE_PATH` holding Playwright, then run:

```bash
HYPERNEO_DATA_DIR="$RUN/data" node .claude/skills/verify/settings-connections-web.mjs <port> "$RUN"
```

No provider key is set anywhere: the custom endpoint is saved without one, and the
Anthropic version header proves headers reach the fixture.

End state, in `$RUN/evidence/`:

- `settings-connections.json`: `passed: true`, `zeroWrites: true`, no page errors.
- Providers, Connectors, Tools, Packs and Devices each open from the sidebar and survive reload, with
  no second row of tabs. Back and Forward move between them.
- Old addresses (`accounts`, `skills`, `mcp-servers`, `web-search`, `remote-daemons`,
  `coding-pack`) open the page that now holds that section.
- Connectors offers Connect Google. Devices allows a waiting relay code. A refused remote
  daemon Test shows its failure.
- Endpoint Test connection reaches the local fixture with no `Origin` and with the
  saved header, and a following HTTP 503 is shown rather than cached.
- Packs holds GitHub polling: interval 0 and 60 are saved, -1 is refused and the field
  restored, and the saved value survives reload. The Exa switch on Tools is saved. No Exa
  key is entered: key saving and removal are component tests.
- `<section>-1280.png` and `<section>-390.png`: nothing leaves the phone width.
