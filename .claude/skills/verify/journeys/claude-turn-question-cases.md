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

Pass `--include-schedule` after the helper path to run the separate scheduled
reminder case. It checks fire, queue dispatch and the next native reply. The
scheduler currently returns `fired` before delivery, and the native inbox does
not receive that queued reminder. The optional case retains this failing check
until scheduled delivery is repaired.

The Claude Code cases use a CLI-owned registration and no Desktop record. They
check the structured question through work.status, Neo's wake, the source-linked
card and todo wait, and retirement after an answer in the CLI transcript. A
separate live permission wait surfaces its reason, refuses a normal continuation,
and clears the reason when the native status changes to busy.
