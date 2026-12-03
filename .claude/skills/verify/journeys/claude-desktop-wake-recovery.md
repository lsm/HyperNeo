# Remote Control recovers from a wake helper that does not forward

Run from the worktree root using the pinned Bun and the isolated setup in
`SKILL.md`. This journey starts a daemon on an ephemeral port and uses a
synthetic Claude Desktop CLI. It needs neither a provider nor an HTTP mock.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-wake-recovery.ts
```

The daemon starts with a live wake helper pinned by Remote Control and a
stopped helper that accepts requests without forwarding them. Invoke
`work.remoteControl` on a stopped worker. Expect one refusal from the unpinned
helper, one replacement prepared with the current brief, and one confirmed
forward. `work.status` must report Remote Control on and return a remote link.
Then invoke `work.remoteControl` on a second worker that starts a headless
turn during the wake. Expect an outside-Desktop refusal and the healthy
wake helper to remain available.

The proof waits through the production wake deadline. Inspect `proof.log`,
`run-status.json` and `native-events.jsonl` for the operation result and relay
counts. The simulated Desktop response covers the daemon contract. A real phone
connection requires a separate live check.
