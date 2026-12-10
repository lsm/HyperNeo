# Readable bilingual pack-setting proposals

Build the web, then run from the worktree root with a fresh synthetic directory:

```bash
bun run --cwd packages/web build
RUN=$(mktemp -d /private/tmp/hn-readable-pack-settings-XXXXXX)
mkdir -p "$RUN/home"
env -i PATH="$PATH" HOME="$RUN/home" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" \
  NODE_PATH=<directory containing playwright> VERIFY_NODE=<node executable> \
  VERIFY_BROWSER=<Chromium executable> \
  bun .claude/skills/verify/pack-settings-readable-table.ts 9471 "$RUN"
```

Use a free non-8399 port. This helper owns its isolated daemon, serves the actual
built web client, and closes both servers and the headless browser in finally.
No model, provider keys, credentials, live DB or desktop GUI are used.

It opens Neo through real WebSocket RPC and proposes settings through Neo's MCP
operation adapter. One card is stored in English and one in Chinese, and each must
read in both languages on `/neo` at 1280 and 390 wide: the title, one sentence per
change and both buttons. Model routes and hold rules must read as sentences, with no
raw JSON, enum names or table. Bot logins and path patterns stay literal, including
pipes, backticks and backslashes. Tapping Apply at 390 wide saves exactly the stored
`values_json` with human provenance, and the card leaves the queue. Changing language
and retrying a pending request must keep the stored text.

Evidence is `evidence/observed.json`, `setting-<stored>-shown-<language>.json` with
matching `-1280.png` and `-390.png` screenshots, and `answered-{en,zh-Hans}.png`.
Inspect the screenshots. This proves daemon-owned text, Markdown rendering and
approval binding, not live model behavior or the phone app.

`pack-preference-answers.ts` covers the same binding across a daemon restart, with
replay, tampering and provenance checks.
