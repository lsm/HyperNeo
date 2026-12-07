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
Invoke `work.remoteControl` on a stopped worker. Expect one refusal, one fresh
helper with the current brief, and one confirmed forward. The replacement
must also enable Remote Control. `work.status` reports it on and returns a
remote link. A second worker that starts a headless turn during the wake must
be refused without retiring the healthy helper.

The quit case stops the fixture's original worker after a bridge has been
recorded. Expect `work.status` to still return the same bridge URL and
`remoteControl: true`. Expect `work.remoteControl` to return `delivered: false`
with zero new native requests.

Inspect `proof.log`, `run-status.json` and `native-events.jsonl` for the
operation results. The [replacement journey](claude-desktop-helper-replacement.md)
checks archive and reopen through the same helper. The fixture simulates native
Desktop responses. A real phone connection requires a separate live check.
