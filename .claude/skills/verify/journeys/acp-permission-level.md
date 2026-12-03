# Start Cursor and Antigravity work at a permission level

Use the isolated daemon and pinned Bun from the Verify skill:

```bash
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/acp-permission-evidence \
  .claude/skills/verify/acp-permission-level.ts 9391
```

The proof puts a fake `cursor-agent` and a fake `agy` first on the daemon's PATH. Both
speak ACP like the real CLIs. Cursor advertises only the `agent`, `plan` and `ask` modes,
so HyperNeo applies the level in its own permission answers. Antigravity advertises
`default`, `accept-edits`, `auto` and `plan` as a `mode` config option, and HyperNeo sets
it with `session/set_config_option`, whose reply carries the applied value. During each
prompt the fake asks for an `edit`, then an `execute` permission, and journals the answers.

It prints one PASS or FAIL line per check and exits non-zero on any failure:

- Cursor `bypassPermissions` allows both requests; `acceptEdits` allows the edit and holds
  the command: `work.status` reports `needs_you` with a `turnQuestion` naming the command
  and the actions `approve` and `deny`. A scheduled-wake daemon note is refused as `busy` and leaves it held; `work.send` with
  `deny` cancels it and the turn ends.
- Antigravity holds a request its policy does not allow the same way; `work.send` with
  `approve` selects the allow-once choice and `deny` cancels.
- Cursor refuses `auto` and `default` as `unsupported` with `notSent: true`, and the CLI
  never starts.
- Antigravity `acceptEdits` sets mode `accept-edits` before the first prompt, and sets it
  again after `work.send` resumes the session.
- Antigravity `bypassPermissions` keeps the native mode and allows both requests.

Evidence: `cursor-acp.jsonl`, `antigravity-acp.jsonl` and `acp-permission-level.json`.

For an attended check, run `agy acp`, call `session/new` and read `modes` and the `mode`
config option; `cursor-agent acp` returns only `agent`, `plan` and `ask`.
