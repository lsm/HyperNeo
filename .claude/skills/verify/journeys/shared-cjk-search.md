# Shared CJK card and message search

Use SKILL.md's resource check and disposable proof-run.sh wrapper. Run one job
at a time; neither helper uses the live daemon, a real database or credentials.

Use neo-card-search-rpc.md for the file/memory, literal wildcard and title-only
scope contracts.

For the changed web search box, build packages/web first under the shared
resource check, then run:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/cjk-search-web.ts
```

Supply NODE_PATH and VERIFY_BROWSER using SKILL.md's browser setup. This helper
serves the fresh web build and owns its daemon on free ports. It uses a valid
hexadecimal session id accepted by the main router, opens quick search and
types 构建. At 390 and 1280 pixels, the real RPC reply must contain only the
message title match, the UI must display that result and the title-only scope
notice, and the page must have no horizontal overflow or browser errors. Browser
HTTP and WebSocket routes allow only the owned frontend's port. Inspect
browser.json and both screenshots; failure screenshots and diagnostic text are
retained when a page assertion fails. A browser launch failure remains unverified.

These proofs exercise the public daemon and web surfaces. They do not establish
that a deployed phone has found an unloaded old card; that acceptance check
remains after rollout.
