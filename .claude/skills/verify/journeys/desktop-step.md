# Approve a form step

Use Bun 1.4.4 and macOS with Finder running. Set EVIDENCE to a new absolute
directory and CARGO_TARGET_DIR to the build directory. The daemon uses a
synthetic Desktop host. The native host uses a fixture document URL and a fake
driver. Finder supplies window identity only. No real input is sent.

```sh
VERIFY_PROOF_PREFIX=step- bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --steps &&
  grep 'PASS step cards' "$EVIDENCE/proof.log" &&
  cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-step.py "$CARGO_TARGET_DIR/debug/desktop-driver-fixture"
```

Expect one card showing both destinations, one dispatch on approval and four
rejected commitments. A truncated read must report its node budget. The native host should allow a click and a Return once
each and refuse six inputs. A protected default button must leave the Return available. Check exit zero.
