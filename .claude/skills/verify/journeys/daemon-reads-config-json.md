# The daemon reads config.json from its data directory

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311 empty
```

Both runs use a fresh database. The CLI port overrides the file, the file
sets the structured log path, and an unknown section warns once. No
`VERIFY_LOG_LEVEL` is set: that warning shows only because the file sets
`logging.logLevel`. With `flags.space` enabled in the file, the first run accepts `spaceEvents` and
`flags.workflowConnectors`, which Space registers, and creates an empty
`space_goals` table. The second sets `HYPERNEO_SPACE=`: that table is absent and
both settings are reported as unsupported.
After startup each run changes the retry limit from 13 to 17, sends a
session message and checks that the queued delivery still uses 13. Check that `daemon_config` starts empty
and a synthetic row survives restart unchanged.

For provider settings, run both cases with a fresh absolute evidence directory per case.

```sh
for source in file env; do
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$source" .claude/skills/verify/provider-config.ts "$source" || exit 1
done
```

Each isolated daemon calls a loopback Ollama server. Check `models.json` for
`/file/api/tags` and the available model `qwen:file`. With `OLLAMA_BASE_URL`
set, expect `/env/api/tags` and `qwen:env` through the same `models.list` RPC.
