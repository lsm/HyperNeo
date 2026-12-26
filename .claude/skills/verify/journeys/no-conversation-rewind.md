# A chat cannot be rewound

Conversation and file rewind were removed. A sent message offers no rewind
action, the daemon has no `rewind.*` method, and the chat still resumes.

Launch an isolated daemon (see SKILL.md), add the dev-proxy provider, create a
session and send one message. Then:

```bash
for m in checkpoints preview execute executeSelective; do
  bun .claude/skills/verify/rpc.ts "rpc:rewind.$m" "{\"sessionId\":\"$SID\"}"
done
bun .claude/skills/verify/rpc.ts rpc:message.send "{\"sessionId\":\"$SID\",\"content\":\"Second turn.\"}"
```

Pass: all four `rewind.*` calls answer with an error naming no handler; the
second message produces a second `result` row; and in the browser, hovering the
first message shows its time, info and copy controls with no "Rewind to here".
