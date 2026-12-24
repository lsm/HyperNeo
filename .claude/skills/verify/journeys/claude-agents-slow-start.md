# A slow program start does not stop the daemon

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/claude-agents-slow-start.ts
```

The helper gives an isolated daemon 2,000 synthetic Claude Desktop chats and a stand-in `claude`
program, and holds every start of that program for 1,350 ms on whichever thread makes it. It then
sends `work.find` over the WebSocket once the daemon's list of live chats is old enough to be read
again. The event loop must not block for 250 ms, and the open chat must still read as running from
what the program printed.
