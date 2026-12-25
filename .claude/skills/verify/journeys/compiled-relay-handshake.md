# Relay pairing from a compiled binary

Relay pairing needs files the compiled binary must carry, and a QR code must
only name an address that leads back to the daemon that made it. Source runs
prove neither.

1. Build the web UI, run `bun run scripts/generate-embedded-assets.ts`, then
   compile `packages/cli/prod-entry.ts` with the release build's flags.
2. Run `<binary> --hyperneo-relay-handshake-check`. It prints
   `PASS: Relay handshake completed` and exits 0. The release workflow builds
   the linux-arm64 binaries on x64, so it runs this step for them on an arm64
   runner before packaging.
3. Run `bash .claude/skills/verify/pair-address-reach.sh <binary>`. Two isolated
   daemons sit behind their own TLS fronts. A pairing code made by the first
   keeps the address of its own front and drops the address of the second.
