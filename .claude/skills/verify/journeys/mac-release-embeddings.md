# Mac release embeddings

Use a native install on each Mac architecture. For a cross-build on a Mac,
install both architectures with `bun install --frozen-lockfile --cpu='*'`.

Run the [compiled embedding check](compiled-embedding-load.md) on both targets.
The Mac fixture calls the production embedder, then encodes a PNG with sharp.
Require the libvips version, a normalized 768-dimensional vector and exit 0.
The ONNX recovery path alone cannot prove that the sharp binding loaded.

Bun extracts the native binding away from its relative library search paths.
The CommonJS entry exposes the binding to the bundler. Load the matching
libvips before requiring sharp and keep its version aligned with sharp's
optional dependencies.

From the same build-only release run, check the [fresh CLI](release-candidate-fresh-install.md)
and [signed desktop sidecar](desktop-release-sidecar.md). Require the expected
commit, embedding readiness after search, and a closed port after desktop exit.
