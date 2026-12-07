# Archive a Codex worker's finished approval reviews

Use a Codex executable with local app-server support. The proof seeds
three guardian review histories in a disposable Codex store, then sends
the worker archive through the production adapter and the real app-server.

```sh
env -i PATH="$PATH" NODE_ENV=test CODEX_CLI_PATH=/absolute/codex-executable \
  bun .claude/skills/verify/codex-shared-archive.ts --guardian
```

The worker and its finished review are archived. Its active review and a
finished review belonging to a different parent stay open. The archive flags
are read from Codex's database. No account, approval action, or model is used.
