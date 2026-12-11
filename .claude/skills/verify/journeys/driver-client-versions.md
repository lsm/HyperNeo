# Verify each driver on its installed client version

Driver health warns when an installed client is newer than its last passed
verify journey. Run the driver's live journey below against the installed
client, using only throwaway sessions the journey creates. Never point a live
check at the human's own sessions. Record a version as verified only after its
journey passes (`work.health` with `action: verified`).

| Driver | Live journey | Throwaway session |
| --- | --- | --- |
| hyperneo | `driver-health.md` | none; isolated daemon |
| claude-code | `claude-code-background.md`, attended live check | the check starts and removes its own `haiku` session |
| claude-desktop | `claude-desktop-mods-engine.md` with Desktop's newest bundled engine | the check starts its own engine session |
| codex-desktop | `codex-new-thread-reaches-app-sidebar.md` with the app's bundled `codex` | temporary `CODEX_HOME`; sidebar rendering stays a human GUI check (`codex-desktop-work-send-journey.md`) |
| copilot-cli | `copilot-owned-live.md` | temporary folder and SDK state directory |
| copilot-desktop | `copilot-desktop-and-cli.md`, attended live check | needs separate approval to use the App's local credential |
| antigravity-desktop | `antigravity-desktop-manage.md`, attended live check | the check creates and archives its own conversation |
| antigravity-cli | `antigravity-cli-turns.md`, attended live check | create one first: `agy -p "Reply with OK." --output-format json` in an empty folder; pass its `conversation_id`, then delete that conversation's step store |
| cursor-cli | `cursor-cli-turns.md`, attended live check | create one first with `cursor-steer-live.ts` in an empty folder (`cursor-cli-steer.md`); pass its session id, then delete its `acp-sessions` folder |

The bundled Desktop engine lives under Claude's application support folder as
`claude-code/<version>/<build>/claude.app`. Use the newest version there; the
mods bridge accepts only the engines in `CLAUDE_DESKTOP_MODS_ENGINES`.

## Results, 2026-11-29

| Driver | Client version | Journey | Result |
| --- | --- | --- | --- |
| hyperneo | daemon 0.64.0 | driver-health | pass |
| claude-code | CLI 2.1.332 | claude-code-background live | pass: listed `working`, then `stopped`, then removed; second archive `unsupported` |
| claude-desktop | Desktop 19.9903.0, engine 2.1.341 | claude-desktop-mods-engine live | pass on 2026-12-11: registration, queued reply in transcript, stop ended `aborted` |
| codex-desktop | Desktop 26.1120.50957, bundled CLI 0.171.0-alpha.13.2 | codex-new-thread-reaches-app-sidebar | pass, `failed=0`; sidebar GUI not checked |
| copilot-cli | SDK 1.0.28 with its bundled runtime 1.0.105; installed CLI 1.0.114 | copilot-owned-live | pass on the runtime the daemon resolves: turn `done`, reply `pong`. CLI 1.0.114 is not reachable through the SDK: it speaks protocol 4, and SDK 1.0.28 through 1.0.34 accept only 3 |
| copilot-desktop | App 1.5.0 | copilot-desktop-and-cli live | not run: needs approval to use the App credential |
| antigravity-desktop | App 2.36.0 | antigravity-desktop-manage live | pass: start, send, rename, archive, `not_open` after archive |
| antigravity-cli | agy 1.5.17 | antigravity-cli-turns live | pass: one finished turn `done`, paged with the cursor |
| cursor-cli | cursor-agent 2026.11.22 | cursor-cli-steer then cursor-cli-turns live | pass: steer cancelled the first prompt, only the steered turn listed |
| cursor-desktop | App 3.32.4 | none | no live journey exists |
