# The daemon reads config.json from its data directory

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311
.claude/skills/verify/with-run.sh .claude/skills/verify/config-file.sh 9311 empty
```

The script writes `$RUN/data/config.json` before launch, then starts the
isolated daemon with `VERIFY_LOG_LEVEL=info`. It passes when the daemon answers
on the `--port` flag although the file sets `server.port`, the file's
`logging.logFile` creates the structured log, and the file enables Space without an environment override. The fresh database
must have an empty `space_goals` table. The second run sets `HYPERNEO_SPACE=` and requires that table to be absent. The daemon accepts `spaceEvents` and
warns once about an unknown section. Use this after changing the loader or
configuration precedence.
