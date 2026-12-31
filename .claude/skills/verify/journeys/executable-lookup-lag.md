# Check worker clients while storage is slow

Run the isolated daemon with a synthetic `claude` command on PATH. The proof
holds the file check for that command for 1.2 seconds during each request and
measures the longest pause of the daemon's event loop.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/executable-lookup-lag.ts
```

- `work.health` returns the client version.
- `work.adapters` with usage finishes the Claude login check.

The proof prints two rows. Each must show one asynchronous call, zero
synchronous calls, and a longest pause below 600 ms.
