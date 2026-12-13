# The daemon reads config.json from its data directory

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311
```

The script writes `$RUN/data/config.json` before launch, then starts the
isolated daemon without `VERIFY_LOG_LEVEL`. It passes when the daemon answers
on the `--port` flag although the file sets `server.port`, the file's
`logging.logFile` creates the structured log, the file's `logging.logLevel`
makes the test-mode daemon print its warnings, and both a section `getConfig()`
does not read yet (`flags`) and an unknown section log one warning each without
stopping startup. Env-over-file order is covered by the loader's unit tests. Use it after changing the
config loader or the order in which values win.

For provider settings, run both cases with a fresh absolute evidence directory per case.

```sh
for source in file env; do
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$source" .claude/skills/verify/provider-config.ts "$source" || exit 1
done
```

Each isolated daemon calls a loopback Ollama server. Check `models.json` for
`/file/api/tags` and the available model `qwen:file`. With `OLLAMA_BASE_URL`
set, expect `/env/api/tags` and `qwen:env` through the same `models.list` RPC.
