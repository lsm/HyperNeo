# A slow `git` start in Neo's home does not stop the daemon

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/home-git-slow-start.ts
```

The helper holds the first `git` start of Neo's home repository for 1,350 ms on whichever thread
makes it. It then creates the home (`neo.home.init`) in an isolated daemon over the WebSocket while
asking for `system.health` the whole time. The home must be created as a Git repository inside the
test folder, and the event loop must not block for 250 ms.
