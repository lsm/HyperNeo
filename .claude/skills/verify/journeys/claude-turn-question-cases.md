# Claude turn-ended question cases

Use the shared metadata-only isolated daemon setup in SKILL.md. Set
`VERIFY_PROOF_PREFIX=r-` and `TMPDIR=/private/tmp` so the synthetic worker sockets
stay within the macOS path limit.

```sh
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-turn-question-cases.ts
```

Real Desktop adapter reads, a real `NeoService` and operations, and synthetic
workers on Unix sockets that write `wrap_up` transcript lines. Neo notifications
are read from its real durable mailbox jobs. A local-human WebSocket client reads
the actual card and submits its answer through operation.invoke. Neo's choices
are scripted operation calls; no model runs. The cases cover Neo answering, the
human card, sessions with no todo, repeat questions, the 2-minute rule, answers
made in Desktop, stale questions, `blocked` with no `ask`, tail and compaction
edges, and a real permission prompt. Evidence is `observed.json` and `proof.log`.

The synthetic CLI serves agents --json from its prepared snapshot through cat,
avoiding a fresh Bun startup for each listing under load. Inbox transport and
transcript parsing still run through the real adapter. The worker must produce
a follow-up reply after the human answer, not merely accept an inbox frame.

A held inbox writes the actual queue-operation enqueue shape so an accepted
reply clears the old question before consumption. The inbox cases run the durable
worker input processor and wait for the native socket to receive each answer.

The scheduled reminder uses the native CLI relay. After the schedule fires, the
case runs the durable worker input processor and reads the worker's next reply
through `work.status`.

The Claude Code cases use a CLI-owned registration and no Desktop record. They
check the structured question through work.status, Neo's wake, the source-linked
card and todo wait, and retirement after an answer in the CLI transcript. A
separate live permission wait surfaces its reason, refuses a normal continuation,
and clears the reason when the native status changes to busy.

Each synthetic worker's registration file carries its status, `waitingFor` and a
`statusUpdatedAt` that moves only when the status changes, as Claude Code writes
them. A native permission wait is then a question to answer in the app. Case 14
runs it for a Desktop and a CLI worker: Neo is told once and relays one card.
While the listing says waiting but the registration says busy or is missing,
`work.status` returns `busy` and the card stays open. A good read keeps the same
question, and the card retires only when the session runs again.

Case 15 starts a timer wait with `neo.todo.wait` and then stops its Desktop worker
at a permission prompt. The report sweep tells Neo once, the relayed card leaves
the wait as it is, and when the session runs again the card retires and the step
still waits on its own timer.

Case 16 calls `neo.todo.wait` on a CLI worker at a prompt. A registration without
`statusUpdatedAt` gives no question: the one-time notice is claimed and the wait
is refused with `worker_at_prompt` and the choice text. With the registration
saying busy the read fails, and the wait is refused with
`worker_status_unavailable`; the step, the claim and Neo's mailbox are unchanged.
A good read with the status time gives the relay text. Ending a wait is never
refused for the prompt.
