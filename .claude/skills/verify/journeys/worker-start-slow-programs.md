# A slow program start does not freeze the daemon while a worker starts

Starting a worker runs `git` to prepare its checkout and `claude` for its first
turn.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/worker-start-slow-programs.ts
```

The helper boots an isolated test daemon with a synthetic repository, a stand-in
`claude` and a synthetic model that needs no key. Over the real WebSocket it
starts one worker that needs a prepared checkout and one Claude worker, holds one
`git` and one `claude` start for 1.35 s each, and keeps asking `system.health`.
End state: the first worker has its own checkout, the second is a recorded Claude
session, and the event loop never stops for 250 ms. Exit status is non-zero on
any miss.
