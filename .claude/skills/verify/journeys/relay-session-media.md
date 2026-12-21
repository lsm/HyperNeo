# Open a Read image and upload a video over relay

Use the isolated setup in the verify skill and a compatible relay v0 node.
Put the evidence directory and temporary files in worker scratch.

```sh
TMPDIR="$SCRATCH" VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --tunnel
```

Pair the test phone from a relay-only invitation. For media, the phone uses
the authenticated tunnel without an Address route. Fetch a seeded Read image
and check its MIME type and byte digest. A missing image index returns 404.
Upload MP4 and QuickTime fixtures at the 8 MiB relay limit and compare their
staged byte digests. A video one byte over the limit closes its tunnel and
leaves no staged file. The existing maximum-sized photo upload and download
also round-trip through the paired phone.

The upload is one base64 JSON envelope in a type 4 frame. Its frame cap allows
the encoded 8 MiB body plus 4 KiB of envelope overhead. The daemon applies the
decoded cap before allocating attachment bytes and stages the upload through
the existing HTTP handler. The tunnel retains its shared memory budget and the
Address upload retains its 100 MiB limit.
