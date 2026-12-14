# Worker start messages refuse oversized CJK tasks whole at 20,000 UTF-16 units

Use SKILL.md's isolated proof wrapper with a fresh evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-message-size-limit.ts
```

The helper starts its own daemon on an ephemeral port with no provider key or
native worker. Only `work.start` is replaced with a synthetic driver that
captures the joined dispatch message and records its receipt. Through the real
`neo.todo.add` MCP operation door it starts a one-character CJK task, then sizes
a CJK task so the joined reply body is exactly 20,000 UTF-16 units. That todo
must reach `doing` with the whole CJK task intact. Adding one more CJK unit
(20,001 UTF-16 units) must block the todo with `message_too_large` and both
UTF-16 and UTF-8 counts, without another `work.start` call. Evidence lands in
`observed.json`; the wrapper deletes the disposable daemon data.
