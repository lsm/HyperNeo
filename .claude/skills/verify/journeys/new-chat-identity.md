# New chat requires a chosen model and thinking level

Build the web at the checked-out head, then run with the pinned Bun and a
Playwright package (see SKILL.md):

```bash
VERIFY_PLAYWRIGHT=<playwright-package-path> VERIFY_MOCK_PORT=19447 VERIFY_KEEP_RUN=1 \
  bash .claude/skills/verify/with-run.sh bash .claude/skills/verify/new-chat-identity.sh 19446
```

The wrapper launches an isolated daemon and mock API and gives it the dev-proxy
Anthropic key. It sets the global defaults to `sonnet`, provider `anthropic` and
`think16k`, so any leak of those defaults is visible. It then:

- calls `rpc:session.create` with no config. The reply must be
  `identity_required ... (missing: provider, model, effort)`.
- opens `/sessions` in light and dark at 1280px and types a prompt. The model pill
  must read `Choose model`, the thinking slider label `Choose`, and Start chat must
  be disabled.
- picks Sonnet; Start chat stays disabled until a thinking level is picked. In
  light it starts the chat and checks the new session stores provider `anthropic`,
  model `sonnet` and `think16k`.
- opens the command palette on a session and runs New session. The page must land
  on `/sessions` with no session added.

Screenshots and `new-chat-identity.json` land in the run's `evidence/`. For a
baseline, run the same command with `VERIFY_PHASE=before` against a web and daemon
built from `origin/dev`; that phase records observations without asserting.
