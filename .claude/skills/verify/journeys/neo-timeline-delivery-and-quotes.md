# Neo timeline delivery and quotes

Run from the worktree with Bun 1.4.4 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-timeline-projections.ts
```

The isolated daemon builds the retry index on a synthetic upgrade fixture with
100,000 historical asks and publications each. Evidence records the migration
time, the immediate transaction window, and a second writer's refusal until
commit. The daemon gateway reads a timeline page in one statement. Check the
recorded plans for indexed reply aggregation and a retry seek by conversation
and original request ID. The retry comparison removes column affinity from the
front-input ID so SQLite can seek the JSON expression as well as the
conversation ID.

The rendered facts match the existing delivery formatter, including the failure
from a front-session copy and its retry outside the page. Legacy question, todo
and matter quotes get their saved excerpts. A publication gets its reply preview
and source key even when its original ask is on an older page.

The timeline RPC, Web journey and 50 ms RPC gate run when later slices wire
those entry points.
