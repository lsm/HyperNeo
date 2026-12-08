# Neo session links protect Remote Control from idle shutoff

Use the isolated setup in `SKILL.md`. This daemon journey uses a synthetic
Claude Desktop CLI and needs no provider or HTTP mock.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-link-protection.ts
```

Publish linked workers and open source cards through Neo's MCP door. Seed the
last known state for these already connected fixtures so the test exercises idle
protection independently of warmup and the host's process estimate. Run the
idle sweep at the recorded fixture time, then read the resulting switches in
the synthetic Desktop records. `work.status` must omit bridge URLs. The fixture starts with Remote Control workers
filling HyperNeo's estimated Desktop process cap and no helper running. Expect
the helper to open and the sweep to keep five workers on and turn six off.
A publication at 59 minutes protects its worker. An open card still protects
at 119 minutes. At 60 and 120 minutes respectively, the normal sweep applies.
A closed card and an unlinked worker are eligible for the normal sweep.
Send a hold over an authenticated daemon socket to model an attached daemon
reporting a linked worker. The owner keeps that worker on, applies the normal
sweep to a worker with an expired hold, and rejects a hold for an unknown worker
or one sent by a local non-daemon caller. Disconnect the peer and advance past
the two-minute hold window. The next sweep turns the attached worker off even
though the peer requested a longer hold.

The journey also boots a second isolated daemon, pairs it to the worker owner,
and opens a card and publishes a link through Neo. Its driver refresh protects
both workers. An open attached card at the two-hour cap does not protect its
worker. After the publishing daemon disconnects, the owner's next sweep after
hold expiry turns off both previously protected workers.

Keep `observed.json`, `native-events.jsonl` and the wrapper exit status. The
synthetic Desktop CLI records the requested changes without opening real apps or
establishing a phone connection.
