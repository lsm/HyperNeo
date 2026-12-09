# A merged observation survives a lost owner handoff

Use shared isolation in `../SKILL.md`; no provider/model/GUI is needed.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/merged-pr-delivery.ts
```

The helper owns an ephemeral test daemon with GitHub and Claude stubs and
rejects all external fetches. It watches the synthetic repository and seeds
merged and closed observations through the real ledger gateway. It discards
the transition return and restarts the daemon. The pending intents must persist.

After assigning the owner, a synthetic trigger rejects worker-input inserts.
A second restart must retain both intents. Once the trigger is removed, two
overlapping sweeps must accept exactly two durable owner inputs even when both
GitHub refreshes return failure results. The sweeps must clear the accepted
intents and fill `told_at`. A third restart and identical GitHub reads must
retain those same two inputs. The historical terminal row must generate no
notice even though it now has an owner.

Inspect `merged-pr-delivery.json` for the pending, rejected, accepted
and restarted states. Jobs are deferred before restart. The proof ends at
durable input acceptance, before provider consumption or native Claude Desktop
delivery. All owned resources close in `finally`.

Unit regressions also cover intent-write rollback, legacy schema upgrade,
persisted activation boundaries, owner discovery, rejected handoff retry and
serialized overlapping delivery. The existing `coding-signoff-scope` journey
must still produce its two terminal owner notices without repeated-read
duplicates, preserving #8544 behavior.

A terminal observation already present before this fix has no trustworthy
lifecycle acknowledgement history. The upgrade deliberately does not replay
that historical backlog. External adapters without keyed idempotent sends can
still duplicate a handoff if the process dies after remote acceptance but before
its local acknowledgement; the durable intent prevents silent loss in that gap.
