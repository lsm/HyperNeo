### Human-approved standing-rule edits

```bash
RUN=$(mktemp -d /private/tmp/hn-rule-answers-XXXXXX)
mkdir -p "$RUN/home"
env -i PATH="$PATH" HOME="$RUN/home" HYPERNEO_DATA_DIR="$RUN/data" NODE_ENV=test \
  bun .claude/skills/verify/neo-rule-answers.ts 9355 "$RUN"
```

This helper starts a real isolated daemon and uses its MCP and WebSocket
`operation.invoke` doors. A system-triggered direct `neo.rule.save` is refused.
A consumed chat reply selecting Apply leaves the rule card open and cannot
authorize a direct agent save. A greeting cannot authorize a change either.
A button approval retains its real questionId in standingRuleSources, which
survives restart. A fixture for a stored pre-upgrade chat answer verifies that
the original receipt authorizes only its exact edit.
A stale worker-permission Settings update cannot overwrite the saved consent
reference. The helper also saves 10 additional rules and observes all of them in `neo.snapshot`.

The preferred `neo.rule.ask {requestId,add?,remove?}` path generates a choice
to apply or keep the current rules and atomically binds its immutable exact edit. Keep, a bare yes or no answer
leaves the rules unchanged. Apply applies only the stored edit; an agent cannot answer,
replace the proposal after consent or pass new edit fields to the questionId-only
`neo.rule.applyAnswer`. Both the human consent and resulting `neo.snapshot`
standingRules survive restart. Successful button consent must also deliver the
updated `state.settings` event over the connected WebSocket; the helper waits
for the exact new rule in this projection, rather than accepting a DB read as
proof that connected clients updated. Pending proposal retries reuse requestId; closed
questions require a new requestId. Evidence is retained even on failure in
`evidence/observed.json`; each daemon and socket closes in `finally`.

Unit contracts also replace one of twenty rules while keeping the other nineteen,
refuse guessed/queued/nonhuman direct-save triggers, and roll back consent and
all edits on infrastructure failure. A stale proposal (a missing removal) stays open after chat without changing rules. Chat sends
remain accepted and notify Neo; `neo.rule.applyAnswer` returns the typed refusal.
The real helper exercises a stale chat `1` through `neo.message.send`, and the
unit journey checks notification and retry idempotency for stale removals.
Synthetic pre-upgrade letter approvals authorize their exact unapplied edit or replay an applied receipt, and cannot authorize a different edit. Only synthetic fixtures are used. This journey
proves the daemon operation and snapshot surfaces; GUI rendering, model choices,
notification completion and deployment are not verified. Neo's default guidance
asks for consent first; the local user can still save directly.
