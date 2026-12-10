# A chat reply that picks nothing leaves a choice card open

Use shared isolation in `../SKILL.md`. No model or GUI is required. From the
worktree root:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/chat-reply-keeps-choice-open.ts
```

The helper owns an ephemeral daemon. It seeds a running todo covered by an open
choice card, then sends human chat replies to the card through
`operation.invoke` `neo.message.send` over the daemon's WebSocket, as the web
reply box does.

A remark that picks no option must appear as a quoted message in chat history,
leave the card open, keep the todo's next step with the human (no idle-worker
wake), and produce no notice in `neo.publication.read`. An invalid option number
also leaves the card open without a notice. A valid option number answers the
card without a notice. A pick that would remove the only plan step leaves the
card open and publishes the plan guard's reason. The helper records
`chat-reply-keeps-choice-open.json` and closes its daemon in finally.
