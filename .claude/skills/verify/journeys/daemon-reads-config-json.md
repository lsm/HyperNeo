# The daemon reads config.json from its data directory

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311
```

The script writes `$RUN/data/config.json` before launch, then starts the
isolated daemon with `VERIFY_LOG_LEVEL=info`. It passes when the daemon answers
on the `--port` flag although the file sets `server.port`, the file's
`logging.logFile` creates the structured log, and both a section `getConfig()`
does not read yet (`flags`) and an unknown section log one warning each without
stopping startup. The script also sends a session message and checks that its
queued delivery has the file's retry limit of 13. Env-over-file order is covered
by the loader's unit tests. Use it after changing the
config loader or the order in which values win.
