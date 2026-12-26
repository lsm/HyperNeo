# Wake an offline iPhone for a Neo reply

Use an isolated daemon, the v1 relay from
[phone pairing QR](relay-enrollment-qr.md) and a scratch directory.
Run the existing phone pairing proof in push mode.

```sh
TMPDIR="$SCRATCH" VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_STACK" --push
```

The paired phone registers a synthetic APNs token with the relay core. Publish
replies through Neo's operation right after the phone connects and after it
closes its session. The first must reach the phone's open session and leave
nothing at the core. The second must wait at the core for the phone to collect.
Decrypt that notice with the
phone's paired key and check the conversation ID, the reply's publication ID and
the reply text, without Markdown. The envelope must not contain that text in clear. The local core has no APNs
sender, so the phone collects the notices itself.

For the release gate, follow the iOS relay reply push journey with a locked
iPhone and a relay core configured for the app's APNs topic and environment.
Keep the existing address push relay running during verification.
