# Keep the selected Neo model visible during fallback

Run [the cross-view browser proof](neo-model-sync-across-views.md) with a fresh
isolated daemon. The helper opens Neo, the root session and Neo Settings in
three tabs. It checks the primary in Settings after picks in each chat.

The helper seeds a temporary Haiku limit in the fixture session, then promotes
Haiku in Settings. Check that `neo.snapshot` reports Haiku while
`session.model.get` still reports Sonnet. Both chat buttons must show Haiku
without a reload. Inspect the deferred screenshots and `neo-model-sync.json`
in the run's evidence directory.

Pick Sonnet in the legacy view while it is already running. Both buttons and
the Settings primary must return to Sonnet.
