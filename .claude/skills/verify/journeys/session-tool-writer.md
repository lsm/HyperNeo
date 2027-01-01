# Session tool preference coordinator (Tools 6d.2a)

Use shared isolated in-process setup in SKILL.md with
`PROOF=.claude/skills/verify/session-tool-writer.ts`. No fixed HTTP port, model
registration or GUI is required. The helper owns a fresh daemon DB, two boots,
its WebSockets and an in-memory MCP fixture. No executable or SDK query starts.

Invoke the coordinator directly and observe stored state through RPC readers.
The [session tools journey](legacy-session-tools.md) covers the wired RPC doors
and cache synchronization. Unload only the owned session before cold readback.

Pass requires:

- Seed a manual session with disabled IDs and saved off choices. Save advanced
  settings and confirm the IDs, choices, frozen alias and native Read preset
  survive cold session.get readback.
- Reject any main-connection prepare or transaction called by the preference
  coordinator or its reader during that save. Unrelated daemon startup SQL may
  continue. Require captureAndCommitOffMain=true: the file-backed daemon uses the
  registered reader operation and the existing atomic writer commit.
- Disable and re-enable the instruction with canonical choices. Cold RPC reads
  must show the choice changing and preserve advanced settings and legacy IDs.
  Record canonicalSkillRoundTrip=true.
- Toggle the canonical MCP choice, retaining the frozen alias and unrelated
  instruction choice.
- Hold a canonical choice commit after capture, edit the stored override directly and release: refuse the stale write without a success notification.
- Inject a session SQL failure during a canonical choice, and verify neither canonical state nor legacy tools changes.
  Only accepted writes reach the committed callback.
- Restart the owned daemon. Canonical/legacy state persists; inventory remains
  not_running and the synthetic MCP protocol fixture lists navigate.

Read evidence/session-tool-writer.json: pass=true, matching selection/rpcReadback,
all coordinator/choice/race/rollback/notification/restart flags true, and false
sdkConsumerWired/sdkApplyVerified/queryStarted flags, with coordinatorInvokedDirectly=true. All resources close in
finally; the held commit is released even if the concurrent RPC fixture fails.

The coordinator captures session/catalog/override/default facts in one reader-worker
transaction supplied by the existing gateway, then passes complete source guards
to the atomic worker commit. It awaits capture before planning or committing.
It uses the choice-change pipeline and preserves saved disabled IDs across settings
writes. Present-null session selection and unsupported versions never fall back to
current catalog preferences. The RPC wiring owns authorization, cache updates
and event publication.

Run write-session-tool-preferences.test.ts, legacy-tool-preferences.test.ts,
change-session-tool-choice.test.ts and tool-preference-commit.test.ts. Fixtures also
cover matching Space defaults, concurrent definition/default edits, missing/closed
sessions and no notification on rejected writes. No active RPC save, SDK attachment
or one-click Use here UI is claimed by this foundation proof.

Run `bun run check:db-main-thread` too. Transactions must be 158 or lower against
the unchanged ceiling; do not raise the baseline or exempt the reader module.
