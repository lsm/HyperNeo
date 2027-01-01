# Compiled binaries load embeddings in a fresh data dir

Release binaries download and extract the ONNX Runtime packages at run time
(`embeddingRuntime` in `embedding-assets.ts`). `onnxruntime-node` then requires
`onnxruntime-common`, whose `main` is `dist/cjs/index.js`. A Bun standalone
executable only reads that `package.json` when it is compiled with
`--compile-autoload-package-json`, so every compile command carries the flag
through `compileArgs` in `scripts/compiled-worker-entrypoints.ts` (the workflow
commands spell it out).

Run from the repo root with a fresh run directory; it needs network access to
npm and Hugging Face. No daemon, provider or GUI is
used:

```bash
bun .claude/skills/verify/compiled-embedding-load.ts /private/tmp/hn-embedding-load-UNIQUE
bun .claude/skills/verify/compiled-embedding-load.ts /private/tmp/hn-embedding-load-x64-UNIQUE bun-darwin-x64
```

The helper compiles `packages/daemon/tests/unit/lib/compiled-embedding-fixture.ts`
with the release compile arguments for the target (default: this machine;
`bun-darwin-x64` runs under Rosetta on Apple silicon), runs it with a fresh
HOME and `HYPERNEO_DATA_DIR`, `NODE_ENV=test` and a minimal environment, and
requires a normalized 768-dimensional vector. Without the flag it fails with
`Cannot find package 'onnxruntime-common'`, the v0.48.0 symptom. Evidence:
`$RUN/evidence/compiled-embedding-load.json`. CI runs it on Windows for pull
requests and on linux-x64 for pushes to dev.

It proves the runtime and model load in a compiled binary. A whole-daemon semantic search in a compiled binary is outside this journey. For daemon startup and worker
loading with the same flags, follow the compiled worker startup check
(`compiled-worker-startup.ts`).

On Apple Silicon, add `--metafile` to the daemon release build and check its
generated `meta.json` with `bun .claude/skills/verify/compiled-embedding-parent.ts meta.json`.
The check follows the daemon's static imports and requires the embedding runtime
to stay outside that graph. It also verifies that the embedding subprocess still
includes the runtime. Run the model load check above to verify that the compiled
runtime can initialize the model.
