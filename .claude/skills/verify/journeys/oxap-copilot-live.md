# Live Copilot CLI chat through OXAP

Use this only when a live proof is requested: it sends two prompts through the
signed-in Copilot account and spends its premium requests. Follow the shared
isolation and pinned Bun in `../SKILL.md` and supply a verified OXAP release
binary as in `oxap-copilot-chat.md`.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/oxap-copilot-live.ts /absolute/oxap RELEASE-NAME SHA256 \
  "$(command -v copilot)" "$HOME" MODEL
```

The daemon, its data and `gh` stub stay isolated. The OXAP hub's environment
sets the signed-in `HOME`, so the hub process and the Copilot CLI it launches
both get it; the CLI needs it to read its keychain token. The hub keeps its
config and session history in the run's data directory, and the CLI's
`COPILOT_HOME` is a fresh directory holding a copy of
`~/.copilot/config.json`, so the CLI writes no session state into the real one.
Anything else either process writes under `$HOME` lands in the real home. The fixture's catalog
serves exactly MODEL.

Pick MODEL from the account's ACP list, not from HyperNeo's static fallback
catalog, which names models the account may not have. List the account's models with `session/new` over `copilot --acp`;
`claude-haiku-4.5` is the cheapest at 0.33×.

The chat answers a first prompt. The daemon saves the native ACP session ID
from the canonical `acp://sessions/` link, and the hub places the session in
the chat's workspace. After a daemon restart, a follow-up on the same native
session recalls a word from the first turn. `copilot-live.json` holds the
replies and IDs; `oap/` and `copilot-logs/` keep the hub history and CLI log.

Add `unavailable` after MODEL, with a model the account lacks such as
`gpt-5-mini`, to check the refusal path at no cost. The CLI answers that
prompt with `Error: Execution failed: Model "…" is not available.` as
ordinary text. The chat must show a failed turn whose error says Copilot
cannot use that model on this account, and no assistant answer.

Tool calls, stop and close are not exercised.
