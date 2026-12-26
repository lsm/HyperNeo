# The built-in Codex model list

Use it after changing the static Codex catalog. An isolated daemon gets a
synthetic Codex API-key provider over RPC, stubs every non-loopback request and
answers the real `models.list` door.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/codex-static-catalog.ts
```

Require exit zero and eleven entries in `codex-models.json`. Run it before and
after the change and `diff` the two files: ids, order, names, aliases, windows
and descriptions must match. `blocked-requests.json` lists what was stubbed.
