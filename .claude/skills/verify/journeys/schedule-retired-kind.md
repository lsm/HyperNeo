# A leftover conversation schedule ends and Neo gets its note

`schedule.session.create` no longer exists. A schedule saved by an older version
is still listed with its note. When it comes due it ends with `source_gone`,
nothing is sent to the conversation, and Neo gets one message with the note. A
daily scheduled task still saves, and Neo can save one that repeats every two
hours; a worker cannot. A weekly one that comes due before Neo is
opened tries again a minute later, then daily, and ends once Neo is open.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  "$PWD/.claude/skills/verify/schedule-retired-kind.ts"
```

No model turn or HTTP mock is needed.
