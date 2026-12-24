# A slow `gh` start does not stop the daemon

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/gh-slow-start.ts
```

The helper gives an isolated daemon a stand-in `gh` and holds every `gh pr` start for 1,350 ms on
whichever thread makes it. It then opens a pull request named in a synthetic todo
(`artifact.reference.resolve`) over the WebSocket while asking for `system.health` the whole time.
The pull request must open with the title `gh` printed, and the event loop must not block for 250 ms.
No real GitHub account or network is used.
