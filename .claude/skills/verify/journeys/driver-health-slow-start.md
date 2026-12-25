# A slow program start does not freeze the daemon during a driver health check

The driver health check asks each installed client for its version by starting
`plutil`, `claude --version` and `copilot --version`.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/driver-health-slow-start.ts
```

The helper boots an isolated test daemon with stand-ins for those programs, holds
the first `plutil` and the first `claude` start for 1.35 s each, runs `work.health`
over the real WebSocket and keeps asking `system.health`. End state: the check
reports every stand-in version and the event loop never stops for 250 ms. Exit
status is non-zero on any miss.
