# A slow git start does not freeze the daemon while a worker's settings are checked

Before a sandboxed worker may start, `git` is asked whether the Claude settings
file it needs is tracked.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/worker-settings-slow-git.ts
```

The helper boots an isolated test daemon with a synthetic repository, a synthetic
model that needs no key, and worker sandboxing on. It starts a worker over the
real WebSocket, holds that one `git` start for 1.35 s and keeps asking
`system.health`. End state: the worker starts in its own checkout with the
sandbox settings written, and the event loop never stops for 250 ms. Exit status
is non-zero on any miss.
