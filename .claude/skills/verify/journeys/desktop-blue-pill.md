# A desktop worker hands off to a fresh context

Run the journey with the pinned Bun from SKILL.md. Give each mode a fresh
absolute evidence directory.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence .claude/skills/verify/desktop-blue-pill.ts turn-end
```

Run again with `missing`, `interrupt`, `reset`, `restart-before`, `restart-after`,
`notice`, `gate`, `early-gate`, `gated-missing`, `compact-gate`, `room`,
`stall`, and `stall-undelivered`. The helper
drives the real desktop worker SDK and operation against a scripted model on a
free loopback port. It approves a synthetic ask,
dispatches its todo and holds a deferred message while the model hands off. No
desktop action runs. The handoff modes report usage above 70% and hand off
from the notice turn.

- `turn-end` observes one fresh SDK conversation with the original dispatched
  brief, the model's note and the screenshot reminder. The queued input
  follows the resume in the same worker and todo.
- `missing` removes the dispatch receipt before the tool call. The model sees
  the refusal and the queued input arrives in the original SDK conversation.
- `interrupt` and `reset` use the public RPCs after the note is saved while the
  old model turn is still held. The worker resumes once ahead of the queued input
  in the same daemon.
- `restart-before` restarts the daemon with the saved handoff before the old
  turn ends. The same worker resumes once before receiving the queued input.
- `restart-after` temporarily prevents metadata settlement, restarts the
  daemon after the resume was consumed, then checks that the new conversation
  survives and the queued input arrives without a second resume.
- `notice` uses synthetic token counts on a 200,000-token model. The SDK
  sees one notice when usage passes 70%, even when queue delivery is held past
  the fixture's shortened queue timeout. It can call another tool and choose to
  call `blue_pill` directly from the notice turn.
- `gate` reports usage within 20,000 tokens of the SDK auto-compaction
  threshold while still below 85%. The SDK refuses a tool call with
  handoff instructions. The model then uses `blue_pill`, resumes the same
  todo, and can call tools in the fresh conversation.
- `early-gate` repeats the gate journey with an 80,000-token model below 70%
  usage. The fixed 20,000-token margin makes the tool refusal the worker's
  first handoff instruction, and no separate 70% notice reaches the model.
- `gated-missing` removes the dispatch receipt before the handoff. After the
  gate denies a tool call, `blue_pill` refuses the handoff and the worker
  can call tools in the same SDK conversation.
- `compact-gate` crosses the SDK's automatic compaction threshold while the
  gate is active. After the SDK emits its compaction boundary, the worker can
  call tools again in the same conversation.
- `room` asks to hand off with an almost empty context. The call is refused,
  the worker ends its turn and no fresh conversation starts.
- `stall` keeps every fresh conversation above 70% with no new message and no
  desktop action. The fourth handoff is refused, the worker goes idle and Neo
  gets one blocked report.
- `stall-undelivered` archives Neo before the report. The refusal tells the
  worker to report the stall itself.

Each run prints its mode and counts. `desktop-blue-pill.json` records the
model requests and tool result. The helper stops the mock and daemon. The
worker reuse behavior is covered by its own implementation slice.
