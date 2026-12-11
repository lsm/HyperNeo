# Claude UUID delivery follows ownership and receiver permission class

Read shared SKILL.md for isolated setup, resource checks and cleanup.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/plain" \
  .claude/skills/verify/claude-owner-delivery.ts plain
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/desktop" \
  .claude/skills/verify/claude-owner-delivery.ts desktop
VERIFY_CLAUDE=/absolute/path/to/installed/claude \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE/native-default" \
  .claude/skills/verify/claude-owner-native.ts default
```

Repeat the native invocation into separate evidence directories with `auto`, `plan`
and `bypassPermissions` to exercise those installed receiver modes. Select
`TMPDIR=/private/tmp` for the native socket paths, per shared setup. The native
helper owns an ephemeral loopback model server, so omit the 8000/8001 preflight.
It supplies its synthetic API key through an isolated native apiKeyHelper,
never through the daemon environment. Its synthetic discovery executable and
process snapshot describe only the owned native child. The native child itself
is the installed executable named by VERIFY_CLAUDE, not the discovery fixture.

Observe observed.json, proof.log and run-status.json for every invocation:

- With no Desktop installation/records in the synthetic home, a busy or idle
  CLI receiver in default, auto, plan or bypassPermissions accepts the matching input
  without a held receipt. Socket-write results remain explicitly unconfirmed.
  Each turn ends in a tool-result row that states no mode, as a running worker's
  transcript does; the mode comes from the newest row that states one.
- Start without Claude transcript or Desktop registration directories; create them
  after daemon startup. A Desktop UUID sent through Code must confirm live input
  in its transcript, and use one auto headless turn when stopped. Registered
  sdk-cli owners must still use the shared receiver-mode matcher.
- A Desktop session whose registration says `spare: true` is open but not started:
  it queues input without running it, so HyperNeo starts it first. Here a user deny
  rule stops the start: the send must name that rule, fail with `not_delivered` and
  `notSent`, write no frame and leave the transcript unchanged. The next send after
  the mark clears must be delivered.
- A starter that Desktop has on record but never opens is replaced once. The send
  waits a minute for it, opens one new starter and is delivered once; the next send
  reuses that starter. The script plays Desktop's side of the hook, so
  `claude-desktop-helper-rules-live.md` proves the start itself.
- Unknown modes, unknown ownership, duplicate live candidates and a wrong local_
  ID or native discovery failing since daemon start writes no input (a later
  failed refresh reuses the last good listing). A stopped CLI target is not resumed. Explicit
  receiver hold/refuse policies remain effective; waiting produces no resend.
- Each native run first sends an opposite-class control directly: the installed
  receive-side gate reports peer_message_hold / mode-mismatch then expired.
  Its approval deadline is shortened to 700 ms only inside that native child.
  Next, an actual isolated-daemon work.send during an active model turn reaches
  the native model's next request without any held event for that input UUID.

The daemon matrix uses synthetic Desktop peers; the native proof uses the installed
receiver with a local model. Neither proves GUI approval/rendering, real providers
or live delivery. Preserve the existing held-retry journey's one-relay fallback.

Also run CLI probe and optional Desktop plugin compatibility contracts from `packages/daemon`:
`bunx vitest run --config vitest.config.ts tests/unit/1-core/drivers/{claude-code-adapter,claude-desktop-mods-driver,claude-owner-delivery}.test.ts`

Its valid receiver fixture must provide a permission mode and receipt-bound
transcript input. The separate missing-mode case must refuse without sending;
plugin queue controls must continue to preserve confirmed native send/steer.
