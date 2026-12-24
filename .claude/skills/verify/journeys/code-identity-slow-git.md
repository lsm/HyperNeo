# Finding a folder's repository does not stop the daemon

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/code-identity-slow-git.ts
```

The helper gives an isolated daemon one synthetic Claude Desktop chat in a real Git checkout with two
remotes, and holds the first `git` start for 1,350 ms on whichever thread makes it. It then sends
`work.find` over the WebSocket while asking for `system.health` the whole time. The checkout must
come back named after its `origin` remote, with both remotes and its history identity, and the event
loop must not block for 250 ms.
