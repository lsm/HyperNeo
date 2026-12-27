# Output sweep receipt

Run `worker-output-ownership.ts` with the isolated metadata-only daemon setup in
the verify skill. The synthetic native build root contains removable Xcode and
Android intermediates alongside protected files. Check that the owner RPC sweep
reports the output root as well as the native removal and retention results.
