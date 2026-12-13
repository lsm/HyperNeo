# The daemon reads config.json from its data directory

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311
```

The script writes `$RUN/data/config.json` before launch, then starts the
isolated daemon with `VERIFY_LOG_LEVEL=info`. It passes when the daemon answers
on the `--port` flag although the file sets `server.port`, the file's
`logging.logFile` creates the structured log, `LOG_LEVEL` beats the file's
`logging.logLevel` with exactly one `overrides config` line, and an unknown
section logs a warning without stopping startup. Use it after changing the
config loader or the order in which values win.
