# A chat reply that picks nothing leaves a choice card open

Use shared isolation in `../SKILL.md`. No model or GUI is required. From the
worktree root:

```sh
RUN=$(mktemp -d /private/tmp/hn-choice-open-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=error \
  bun .claude/skills/verify/chat-reply-keeps-choice-open.ts "$RUN"
```

The helper owns an ephemeral daemon. It seeds a running todo covered by an open
choice card, then sends human chat replies to the card through
`operation.invoke` `neo.message.send` over the daemon's WebSocket, as the web
reply box does.

A remark that picks no option must leave the card open, keep the todo's next
step with the human (no idle-worker wake), and publish one "The card is still
open." notice, read back through `neo.publication.read`. An option number the
card does not have does the same. A reply by number answers the card with that
option and publishes no notice. The helper records
`evidence/chat-reply-keeps-choice-open.json` and closes its daemon in finally.

Web and iOS rendering of the notice are not exercised here.
