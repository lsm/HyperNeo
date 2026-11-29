# Live Copilot CLI worker turn

The owned lifecycle journeys use a fixture CLI. This attended check opens the
daemon's real Copilot worker on the installed, signed-in CLI and spends one
request:

```sh
NODE_ENV=test bun .claude/skills/verify/copilot-owned-live.ts --attended \
  claude-haiku-4.5 /absolute/evidence
```

It uses a temporary work folder and SDK state directory, so no existing
Copilot session is touched. It resolves the runtime the way the daemon does:
`COPILOT_CLI_PATH` when set, otherwise the SDK's bundled runtime. The
`copilot` on `PATH` is not what the daemon runs. It opens the worker with the
runtime version the daemon accepts, sends one prompt and waits for the turn to
settle. It passes when the turn ends `done` with a reply containing `pong`.

Pick a model from the account's catalog. `copilot-owned-live.json` holds the
runtime source, the accepted runtime and the open error or turn result. To
diagnose another runtime, set `COPILOT_CLI_PATH` and add a fourth argument with
the version to accept; that run does not verify the daemon. An SDK protocol
mismatch in the open error means no SDK release can drive that runtime yet.
