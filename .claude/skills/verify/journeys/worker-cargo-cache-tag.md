# Reclaim a Cargo cache with a signature-only tag

Run the [last owner archive journey](worker-cargo-output-without-todo.md). Its
fixture writes a `CACHEDIR.TAG` containing only the 43-byte signature. The
[cache directory tag specification](https://bford.info/cachedir/) permits the
file to end immediately after the signature.

Check the wrapper exit code and `cargo.json`. `live` must be 5 and `archived`
must be 0. A reader that requires a trailing newline leaves `archived` at 5.
