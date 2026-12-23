# Check release version metadata

Run on the version PR head merged with the current target branch, using Bun
1.5.0. This journey changes no account, starts no daemon and publishes nothing.

Create a fresh disposable HOME, TMPDIR and HYPERNEO_DATA_DIR. From the checkout,
run both user-facing version commands with an otherwise empty environment:

```sh
env -i HOME="$RUN/home" TMPDIR="$RUN/tmp" HYPERNEO_DATA_DIR="$RUN/data" \
  NODE_ENV=test PATH="$PATH" bun packages/cli/main.ts --version
env -i HOME="$RUN/home" TMPDIR="$RUN/tmp" HYPERNEO_DATA_DIR="$RUN/data" \
  NODE_ENV=test PATH="$PATH" bun packages/cli/daemon-entry.ts --version
```

Both commands must exit zero and print the candidate release version exactly.
Record each exit code and the number of matching outputs (expected: two).
Check every root, packages/* and npm/* package version, both npm wrappers'
optional dependency pins, the Tauri version and the hyperneo-desktop entries in
Cargo.toml and Cargo.lock against that same version. Record the manifest and pin
counts, and require zero mismatches. Run `bun install --frozen-lockfile` and
require no lockfile changes after the version update.

Remove only this run's disposable directories after recording the results.
The observable result is that CLI and standalone daemon users see the same
release version. This does not prove signed installers, native form behavior,
or release publication; those need their own release journeys after merge.
