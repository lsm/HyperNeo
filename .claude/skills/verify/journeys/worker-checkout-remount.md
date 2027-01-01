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
daemon. Legacy checkout and output receipts lack a stable volume binding, so
cleanup keeps the checkouts and both output directories. The worker brief can
still read exclusions from a matching legacy record. On HFS+, the sparse worker
starts with its exclusions in the brief and the exclusive worker reserves its
folder. Archiving both reports that a stable volume identity could not be
recorded. The sweep reports the generated outputs as `volume_binding_unverified`
and leaves them in place.

Rename the APFS backing image while it is mounted. The daemon must refuse to
use the sparse record for cleanup while the backing image is unavailable.
The sparse Copilot worker must still resume and receive the restore command
from its matching local identity. Warm a worker brief with a stable-only
record, then rename the backing image again. The next worker read must reuse
the recent proof while cleanup still requires fresh proof. Restore the image
name before remounting.

Require exit code zero and check `worker-checkout-identity.json`. The daemon
must release the original HyperNeo, exclusive and sparse Copilot checkouts
and two generated outputs after reattach. A replacement, edits, unpublished
commits, an open file and a checkout referenced by an open session must be
kept. The helper detaches the images and the wrapper removes their files.
