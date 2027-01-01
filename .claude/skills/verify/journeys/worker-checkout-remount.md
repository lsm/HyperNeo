# Release worker checkouts after an APFS remount

Run on a Mac with APFS on local NVMe storage. Use the pinned Bun version, a
dedicated scratch directory in `TMPDIR`, and a fresh evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh "$out" \
  .claude/skills/verify/worker-checkout-identity.ts "$TMPDIR/remount"
```

The helper creates two small disposable APFS images and one HFS+ image. It mounts the second
image so that the original receives a different device number on reattach.
It checks that the volume UUID, inode and birth time survive. A byte-for-byte
copy has the same volume UUID and must be kept when archived through the
daemon. An old device-number-only checkout or exclusion record is also kept. The worker
brief can still read exclusions from a matching legacy record. The HFS+ sparse
worker starts with its exclusions in the brief and its checkout is kept at archive.

Require exit code zero and check `worker-checkout-identity.json`. The daemon
must release the original HyperNeo, exclusive and sparse Copilot checkouts
and two generated outputs after reattach. A replacement, edits, unpublished
commits, an open file and a checkout referenced by an open session must be
kept. The helper detaches the images and the wrapper removes their files.
