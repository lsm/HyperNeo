# Move the legacy Neo folder on startup

Run from the repository root with a fresh absolute run directory and a free
port (never 8399):

```sh
bash .claude/skills/verify/neo-folder-move.sh 9371 "$RUN"
```

The isolated daemon starts with a configured `HYPERNEO_DATA_DIR`, opens Neo and
finishes one turn. The proof then rewinds the install to the legacy state: the
Neo folder sits at `<data>/Neo`, the root session record and its SDK origin
point there, and the SDK transcript lives under the old workspace's projects
directory. A marker document and a Git repository seed the folder.

After a restart, check for exit code 0 and the PASS line. The legacy folder
must be gone, the marker must live under the worker-root Neo folder, the root
session record must point at the worker root, the folder's existing `.git` must
still hold the marker commit, and the next turn must resume the same SDK
session: its transcript is recovered into the new workspace's projects
directory and `sdk_origin_path` adopts the worker root. Evidence lands in
`$RUN/evidence` (session row, marker log, resumed origin).
