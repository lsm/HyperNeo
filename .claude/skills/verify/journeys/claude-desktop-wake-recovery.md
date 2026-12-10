# Remote Control recovers from a wake helper that does not forward

Run from the worktree root using the pinned Bun and the isolated setup in
`SKILL.md`. This journey starts a daemon on an ephemeral port and uses a
synthetic Claude Desktop CLI. It needs neither a provider nor an HTTP mock.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-wake-recovery.ts
```

The daemon starts with the two legacy helpers, an outdated version of the
combined helper, and a current helper that accepts requests without forwarding.
Invoke `neo.session.follow` on a stopped worker. The first attempt sends one
wake and reports that Claude Desktop did not start the worker. Follow
again and expect one fresh helper, one confirmed forward and an `on` result
with the bridge link. `work.status` reports `on` without a bridge URL. A
second worker that starts a headless turn during wake returns the ownership reason and
the healthy helper remains available.

Disconnect the original worker's Remote Control while retaining its Desktop
process and old bridge ID. Expect `work.status` to report the last `on` state
without a URL. Follow again and expect two native reads, one switch and only
the newly appended bridge URL.

Try to archive a worker with no release provenance and an active Remote
Control client. Expect one archive refusal, a `not_delivered` RPC result,
zero off requests, and the existing link still on. For a released worker,
first refuse the off request and expect the native reason with no archive.
Allow an explicit second Archive request and expect one native off call,
one archive, and an archived result from RPC.
If a person types into another released worker while its Remote Control
turns off, expect one native off call, no archive, and the reason that the
worker was used.

Put the replacement helper in a waiting state with a named approval. A
standalone archive refusal triggers no background helper probe. A Remote
Control request and a Follow both report the approval. Neo receives one
blocked report and the helper receives no request while waiting. Return the
helper to idle and expect one native enable request and `work.status` to show
`on` without another Follow. A second queued worker is archived during the
wait. Its link refresh reports the archive reason once replay finishes.
A linked worker starts an outside turn during the approval. Replay reports
that reason with state `connecting`. Restore Desktop ownership and expect the
normal linked retry to turn Remote Control on without another Follow.

Hold a native read after the helper starts replaying a queued request. Stop the
isolated daemon while the read is pending. Expect shutdown to finish within
six seconds and no enable request for that worker.

To check what a person sees on a publication card, use the shared headless
browser setup in `SKILL.md` and run:

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-approval-web.ts
```

The actual web component receives controlled RPC results and link events.
Click Open to see the approval reason. On background success the reason
disappears. On background failure the card replaces it with the new reason.

Inspect `proof.log`, `run-status.json` and `native-events.jsonl` for the
operation results. The [replacement journey](claude-desktop-helper-replacement.md)
checks archive and reopen through the same helper. The fixture simulates native
Desktop responses. A real phone connection requires a separate live check.
