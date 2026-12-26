# Resolve a launch with an empty app bundle

Build the macOS [driver fixture](desktop-driver-private-channel.md) with
`--cfg test`. For a deterministic second path, link a fixture object with
`-C link-arg=<object>` that defines `LSCopyApplicationURLsForBundleIdentifier`.
Return a retained CFArray of file URLs for a temporary app and the system
Calculator. Leave the filesystem and signature checks real.

Use `WorkerDrivers.resolve('launch_app', {'bundle_id': 'com.apple.calculator'})`
over the fixture control socket. No launch or grant is needed.

- With no `Contents/Info.plist` and an empty `Contents/MacOS`, expect Calculator's signed identity.
- Deny directory reads or put a file in that directory. Expect `target_mismatch`.
- Return only the temporary URL. Expect `target_unverified` with an unsigned executable and `target_mismatch` when empty.

Restore directory permissions before removing the fixture.
