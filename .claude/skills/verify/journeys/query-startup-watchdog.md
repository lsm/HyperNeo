# A chat turn starts without tripping the startup watchdog

A fresh session gets a reply to two messages from the mock model, and the daemon
log has no `SDK startup` timeout or liveness line. The failure branches are not
driven here; `query-runner.test.ts` covers them.

```bash
VERIFY_MOCK_PORT=8012 VERIFY_LOG_LEVEL=info VERIFY_NORMAL_PRIORITY=1 \
  bash .claude/skills/verify/with-run.sh bash -c '
    .claude/skills/verify/launch.sh 9312 "$RUN" &&
    .claude/skills/verify/query-startup.sh 9312 "$RUN" &&
    grep "SDK subprocess spawned" "$RUN/daemon.log"'
```
