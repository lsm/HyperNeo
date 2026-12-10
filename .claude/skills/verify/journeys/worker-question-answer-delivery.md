# A worker receives the human’s answer after the last wait ends

Use SKILL.md's `proof-run.sh` wrapper with
`PROOF=.claude/skills/verify/worker-question-answer-delivery.ts` and no extra
arguments. The daemon and loopback Anthropic SSE model use ephemeral ports. The
helper uses synthetic HOME/data/DB, a refusing GitHub stub and a sandbox-disabled
SDK transport fixture. It disables external registry MCP servers.

The bound worker reports through the real session door with the isolated
daemon's enrolled local credential. Relay the report and read the stored
`blocked/waiting` step. Open a second card. Answer the relayed card over
WebSocket RPC and check that the pending route has no receipt and the worker
transcript has no answer. Answer the second card, read the step as `doing`, and
run the driver refresh. The worker SDK consumes the deferred answer once. Neo's
model input must contain the answer in its durable context. Read the worker's
consumed input and verify it names the button the human pressed on the card and
includes the full question ID and its `hyperneo question` command on one line.

Create another card and reply through `neo.message.send` with a question quote
and a new requestId. Invoke `neo.question.recordReply` as Neo, since the loopback
model does not call tools. The consumed worker input names chat as the answer
source, retains the human's original words and includes the verification line
with that card's ID. Keep both notes in `observed.json`.

For restart recovery, defer a submitted reply behind a second card, then close
that card. Restart the daemon with an unclaimed pending answer and a saved
refresh job. The job submits the answer and a refresh confirms the SDK receipt.
The worker's note identifies the card submission and includes the verification line.
Seed one historical Neo-resolved question and check that the worker input says
Neo resolved it and includes the stored reason. Replay the original chat
request and a closed button answer. Each of the four answer receipts identifies
exactly one consumed worker user-message row.
Continue the worker with one more unanswered card and read it back as retired.

Inline dispatch is scoped to the answered question for both buttons and chat.
An unrelated pending route must neither send nor write to its step before this
answer returns. The refresh job retains the full sweep for restart recovery.

Use the metadata-only companion with
`PROOF=.claude/skills/verify/worker-question-answer-scope.ts` and SKILL.md's
proof-run.sh wrapper. It needs no model or fixed port. It seeds another pending
HyperNeo route on a synthetic remote daemon and holds only that transport's
response behind a controlled barrier. The real target answer RPC must return
without starting that unrelated transport; the target remains pending until native admission while the unrelated answer stays pending. evidence/observed.json records which action happened first.

Use the same metadata-only wrapper with
`PROOF=.claude/skills/verify/worker-question-answer-concurrency.ts` to overlap
the real answer RPC with a delivery sweep for the same card. A controlled
sender-title read pauses the real message.send after limiter admission; the
competing sweep observes the persisted pending input and submits no second
native message. The card stays pending until native admission, then a delivery
sweep must accept it and set the todo doing. Keep observed.json with both transport outcomes and the final card/todo,
plus cleanup.json and run-status.json. This helper needs no model or fixed port.

For external-worker answers, run worker-question-answer-external.md. It covers
certainty-aware refusal retry and lost-acknowledgement reconciliation through the
production Codex adapter and runs the delivered lookup command with Codex,
Claude Desktop and HyperNeo session identities. This SDK journey covers
HyperNeo session delivery.

Keep evidence/button.json, observed.json, model request files, proof.log and
cleanup.json. The helper closes its app/model, verifies both owned listening ports
can be rebound, removes its temporary data and then exits explicitly so SDK idle
timers cannot retain the proof process. Assertions and cleanup failures retain a
nonzero exit status. This proves RPC, queue, SDK consumption and synthetic restart
recovery. Native external apps, GUI rendering and agent triage are outside this
SDK journey; the companion external journey covers synthetic external delivery.
