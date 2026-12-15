# Identify synchronous feed work after a directory listing

Run the isolated daemon with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/lag-activity-burst.ts --resumed
```

The WebSocket request runs the Claude feed with a synthetic directory. It models a
1,600 ms asynchronous wait for the list followed by a 1,350 ms synchronous pause
inside pending path selection. A later burst evicts the phase from recent activity.
The diagnostic must still name `feed:claude:pending` and measure between 1,000 and
2,500 ms, excluding the listing wait. The plain warning must retain its original format.
