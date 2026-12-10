# A non-terminal PR event survives a restart, and an unowned skip is logged

Use shared isolation in `../SKILL.md`; no provider/model/GUI is needed.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/pr-event-restart.ts
```

The helper owns an ephemeral test daemon with GitHub/Claude stubs and rejects
all external fetches. A synthetic repo with no merge policy has an owned PR
(#188) and an unowned PR (#2). The production coding-pack sweep records #188
at waiting_human. A changes-requested observation is then written through the
real ledger gateway and its transition return discarded, and the daemon
restarts before delivery. The next sweep must accept exactly one durable worker
input telling the owner that changes were requested. A repeated sweep must
leave the same input in the queue. The unowned PR turning failing must log
`PR event ... skipped: synthetic/no-policy#2 has no owner`.

Inspect `pr-event-restart.json` for the ledger before and after the
restart, the accepted worker input, and the skip warnings. The proof ends at
durable input acceptance, before provider consumption or native Claude Desktop
delivery.

The fixture explicitly watches its synthetic repository before the first sweep.
That watch survives restart; merge-policy preferences remain unanswered.
