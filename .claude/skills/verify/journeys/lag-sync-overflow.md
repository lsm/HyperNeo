# Identify the synchronous stall after an activity burst

Use two fresh evidence directories on an isolated test host.

```sh
bash .claude/skills/verify/proof-run.sh "$OVERFLOW" .claude/skills/verify/lag-activity-burst.ts --overflow
bash .claude/skills/verify/proof-run.sh "$CONTROL" .claude/skills/verify/lag-activity-burst.ts
```

The WebSocket request models a 1,350 ms synchronous wait followed by 300 short phases
in the overflow run or 138 in the control. Only the first run should evict the stall
from the activity list. Both reports must name the blocked scanner in `longestSyncPhase`,
measure at least one second, and omit the request body. The matching warning must retain its original duration-only format.
The earlier startup stall must not carry over.
