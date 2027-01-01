# Release worker checkouts after an APFS remount

Run on a Mac with APFS on local NVMe storage. Use the pinned Bun version, a
dedicated scratch directory in `TMPDIR`, and a fresh evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh "$out" \
  .claude/skills/verify/worker-checkout-identity.ts "$TMPDIR/remount"
```

The helper creates two small disposable APFS images. It mounts the second
image so that the original receives a different device number on reattach.
It checks that the volume UUID, inode and birth time survive. A byte-for-byte
copy has the same volume UUID and must be kept when archived through the
daemon. An old device-number-only checkout or exclusion record is also kept.

Require exit code zero and check `worker-checkout-identity.json`. The daemon
must release the original HyperNeo, exclusive and sparse Copilot checkouts
and two generated outputs after reattach. A replacement, edits, unpublished
commits, an open file and a checkout referenced by an open session must be
kept. The helper detaches both images and the wrapper removes their files.
