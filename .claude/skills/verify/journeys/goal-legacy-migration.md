# A legacy goal is migrated into rounds when the daemon upgrades

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-legacy-migration.ts
```

The helper starts real daemons on one fresh synthetic DB, with a loopback
ephemeral port and the refusing GitHub stub. It calls operations over the
owner-only local socket. No provider or model is called.

- First start: root Neo creates two goals without a planner, the old way. One
  has an open ask, a works note and a journal entry; the other has no ask. The
  helper then clears the `migration_550` marker, so the next start upgrades the
  DB as a daemon coming from an older build would.
- Upgraded start: both goals have the owner session's model as their planner
  and Neo's todo sink with a `start` target on `hyperneo`. The first goal's
  summary keeps its old text and adds the works note and the journal. The works
  note and the journal row are still stored. The first goal opens round 1. The
  second waits in `human` with "no open ask" in `goal_questions` and opens no
  round.
- Restart: nothing changes, and there is still one question.

Inspect `goal-legacy-migration.json` for the goals before the upgrade, after it,
and after the restart.
