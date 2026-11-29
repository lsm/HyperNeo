# Live Copilot CLI worker turn

The owned lifecycle journeys use a fixture CLI. This attended check opens the
daemon's real Copilot worker on the installed, signed-in CLI and spends one
request:

```sh
NODE_ENV=test bun .claude/skills/verify/copilot-owned-live.ts --attended \
  "$(command -v copilot)" claude-haiku-4.5 /absolute/evidence
```

It uses a temporary work folder and SDK state directory, so no existing
Copilot session is touched. It opens the worker with the runtime version the
daemon accepts, sends one prompt and waits for the turn to settle. It passes
when the turn ends `done` with a reply containing `pong`.

Pick a model from the account's catalog. `copilot-owned-live.json` holds the
installed version, the accepted runtime and the open error or turn result.
Add a fifth argument to try another accepted runtime version; that run only
diagnoses a pin and does not verify the daemon.
