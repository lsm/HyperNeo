## work.start applies a requested permission mode or refuses the start

Build the web bundle first (`cd packages/web && bun run build`), then run on a free
port (never 8399). Set `VERIFY_MOCK_PORT` when port 8000 is taken.

```bash
TMPDIR=/tmp .claude/skills/verify/work-start-permission-mode.sh 9341
```

The script puts the synthetic `claude`/`script` fixture
(`packages/daemon/tests/fixtures/claude-b1-cli.ts`) first on the daemon's PATH, imports one
synthetic desk helper so `claude-desktop` exists, and starts an isolated daemon with
`launch.sh` (no provider key; the dev-proxy key goes in over RPC). It then calls
`work.start` four times with an explicit `permissionMode`:

- `claude-desktop` with `bypassPermissions` while the global worker setting is unset (`auto`).
- `claude-code` with `acceptEdits`; the fixture answers `claude --bg` and `claude agents`.
- `hyperneo` with `acceptEdits`, then `session.get` on the new session.
- `hyperneo` with `auto`.
- `copilot-cli` with `bypassPermissions`, then `auto`, then `default` with `copilotClient: desktop`.
  The synthetic Copilot runtime (`packages/daemon/tests/fixtures/copilot-sdk.ts`) reaches
  the daemon through `VERIFY_COPILOT_CLI_PATH`, which `launch.sh` passes as `COPILOT_CLI_PATH`.

`work-start-permission-mode-check.ts` prints one PASS or FAIL line per check and exits
non-zero on any failure:

- The Desktop preparation launch carries `--permission-mode bypassPermissions`.
- `claude --bg` carries `--permission-mode acceptEdits`, and the start reports
  `permissionMode: acceptEdits`.
- The HyperNeo start reports `permissionMode: acceptEdits` and its session config holds it.
- HyperNeo refuses `auto` as `unsupported` with `notSent: true`.
- The Copilot start reports `permissionMode: bypassPermissions`, and the runtime gets
  `session.permissions.setMode` with `allow-all` before the first `session.send`.
- Copilot refuses `auto`, and `default` on disconnected Copilot Desktop, as `unsupported` with `notSent: true`. The `control-manual` run in [Copilot Desktop and CLI](copilot-desktop-and-cli.md) covers `default` with a connected App 1.5 peer.

Evidence is in `$RUN/evidence/`: one reply file per start, `hyperneo-session.json` and
`launch-args.jsonl`. The Desktop start may end `not_delivered`: the fixture stops after
the launch, and this journey checks only the mode the launcher receives.
