# A follow-up's receipt finds its answer in work.status

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper writes
a synthetic Desktop record and transcript under its disposable HOME and needs no
model or provider.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-follow-up-receipt.ts
```

Claude records a follow-up under a row id of its own and keeps the sent id in
`origin.msg_id`. The real `work.status` must return `observed` and the right answer
for a follow-up that opened a turn and for one read in the middle of a turn. A
receipt whose id is not in the transcript must stay `unavailable`.
Evidence is `observed.json` and `proof.log`.
