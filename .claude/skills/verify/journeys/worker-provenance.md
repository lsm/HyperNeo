# Observed worker provenance at delivery

Read shared SKILL.md. Run from the worktree root:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/worker-provenance.ts 0
```

This metadata-only helper owns a fresh daemon on an ephemeral non-8399 port,
synthetic Claude CLI and Desktop registrations, bootstrap transcripts and private
inbox sockets. No real provider, credentials, desktop process or live DB is used.
The synthetic CLI records Opus 5.5/medium in the bootstrap assistant envelope.

Public WebSocket work.start must deliver that observed Agent line in a provenance
block of at most 270 bytes in the first task input after import, matched to its
native inbox receipt. Then the real todo runner for a core.evidence file-check
task (whose pack publishes no workerBrief) calls public work.status and work.send:
stale row values are replaced with Opus 5.5/medium, then Sonnet 5/high, then Sonnet
5/unknown. The native transcript follow-ups contain a delivery ID and the
requested instruction, with no provenance or PR-attribution block. The observed model and effort are stored on the todo.
Same-ref bind preserves identity; replacement clears it. observed.json retains
RPC replies, native frames and delivered text; run-status.json confirms cleanup.

Native UI rendering, real provider turns, remote daemon forwarding and real
Codex/Copilot clients are unverified. Unit adapter tests cover the other first-input
boundaries and HyperNeo effort without request.effort.

The same helper also enters the real daemon's production MCP operation registry:
neo.matter.propose and neo.todo.add create todos with a bind target, which must
immediately store observed identity. A bind target naming a second synthetic Claude worker must
read that worker's Sonnet/high identity. This exercises production todoControls wiring,
not just a runner supplied by a test harness. Failed/malformed status responses
preserve the last observed pair; a successful status with absent fields still
records explicit unknown (unit regression coverage).

Each provenance brief leads with a fresh delivery UUID within the first 80
characters. The native-inbox proof checks that stored openings appear in their
actual inputs and differ across follow-ups. Unit regressions use receiptless
sends to a shared worker: another todo's input cannot land the lost send or
supply its reply, even with identical task text and observed identity. Repeated
identical follow-ups on the same todo also get distinct openings.

A synthetic Codex state DB is seeded before daemon creation so the production
Codex adapter is registered. Its public work.status returns no model/effort;
refreshing a bound todo must retain the pair previously confirmed at start.
This identity-silent read supplies no newer observation. A successful partial
observation still replaces the pair together (missing effort becomes unknown),
and an explicit identityObservation with no fields clears both to unknown.
The unit follow-up regression checks that the Codex input carries just the
delivery ID and the instruction. Codex status does not yet observe model or
effort changes.

The helper seeds an accepted historical ask for its unrelated work fixture.
Use new-work-source.md for the real proposal and human-approval path.
