# A schedule whose conversation is archived

Neo opens, creation with an unknown adapter is refused, and a one-time schedule
for a synthetic Codex conversation comes due after that conversation is archived.
The schedule ends with `target_gone`, nothing is sent to the conversation, and
Neo gets one message with the schedule's note.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  "$PWD/.claude/skills/verify/schedule-archived-target.ts"
```

No model turn or HTTP mock is needed. The Codex replies are synthetic.
