# Check Cargo guidance in the Desktop worker brief

Run the [Codex opening turn journey](codex-start-turn-id.md) with a synthetic
Desktop owner. Read `evidence/bootstrap-codex.jsonl` and select the single
`thread/start` request. Its `developerInstructions` must require exporting
`CARGO_TARGET_DIR` and `CARGO_BUILD_BUILD_DIR` together to the job build paths
for every Cargo command or script, including host and cross builds. Compare the
brief’s UTF-8 byte count with the baseline using the same path lengths.

Run the [Cargo output journey](worker-cargo-output.md) to check the effect with
a synthetic shared build directory. Count intermediate files before and after
the build with both variables set. This checks what happens when the worker
follows the brief. The Desktop owner supplies its own shell environment.
