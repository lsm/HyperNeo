# Exact worker final lines become visible todo blockers

Use the shared metadata-only setup and cleanup in SKILL.md:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/worker-blocker-lines.ts verify
```

The helper owns an ephemeral daemon, disposable manual sessions, and refusing
GitHub stub. Synthetic SDK input/results go through the production writers.
The real work.status adapter and Neo refresh must turn an exact final
`Blocked (needs_human): reason` line into a saved report with a triage hint for
Neo. The todo stays doing until a card opens. If Neo can answer, it must reply to the worker;
otherwise it asks a linked choice question or sends an open-ended question as a plain message. After an untouched
60 minutes with no linked open question, the human gets no card. An exact environment line becomes an environment blocker without a
human card. A marker before a different last line keeps ordinary behavior.
Read the resulting public snapshot, advance the fixture clock past the hour, open a linked card as Neo would, answer it through the public RPC, and verify delivery to the assigned worker without reopening the card on report replay. Retain blocker-lines.json and proof.log.
No model reasoning or GUI rendering is claimed. All owned resources close in finally.

An exact `Blocked (waiting): <PR URLs>` line appears as a wait in `neo.matter.read`.
Synthetic PR results keep it waiting past the stall window and through the
first merge. The last merge releases the wait and queues one continuation for
the assigned worker. A waiting line without a PR URL leaves the todo doing.

An exact `Blocked (waiting): <minutes> min: <what to check then>` line appears as
a wait ending that many minutes later. Nothing is sent before then. Once the
clock passes it, the assigned worker gets one continuation carrying the check.

An answered card whose worker-delivery route is still pending must not create
another human card after the hour. The focused runner regression rejects the
send, observes one pending answer route, then refreshes twice: the answered card
stays the only card. The answer ends the card wait and the delivery route stays pending.

Repeat the helper with `verify --prior-question` to start with a linked card
created before worker triage. Its later human answer must end the card wait.
Its earlier creation time must not cause another card.
