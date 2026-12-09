### Coding PR notices while CI runs

Run the isolated daemon proof from the repository root:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-ci-notices.ts verify
```

Use `reproduce` on the reproduction commit. The production coding-pack sweep reads
a synthetic pending PR and routes its notices to an isolated worker mailbox. The
baseline sends CI reminders. The fixed run sends no reminders or escalations
through 60 minutes. A synthetic confirmed merge receipt then goes through the production
merge sweep and coding-pack event delivery; the same owner receives one confirmation.
The evidence records the observed state, notices and mailbox count.
The proof uses no live GitHub calls or provider turns; it does not prove model
consumption of the mailbox.

Use `stalled` in place of `verify` to drive the production pack sweep through a
pending CI observation with an unchanged head. Read `stalled-ci.json`. The
worker's delivery queue stays empty through minute 64 and receives one reminder
at minute 65 and another at minute 85. The coding pack holds one P3 escalation for Neo at
minute 105. Later pack sweeps hold no duplicate. The attention entry journey
checks delivery of held rows in a round. Before the fix, this mode fails
with both queues empty.
