# macOS release disk images

## Busy temporary image

On a Mac, use the Tauri bundler script from the CLI version used by the release
job. For example, save the `bundle_dmg` source at the `tauri-cli-v2.13.0` tag in
`tauri-apps/tauri` (`crates/tauri-bundler/src/bundle/macos/dmg/bundle_dmg`).
The proof runs that script and holds the writable image busy with a process
whose working directory is on the image. It uses a fixture folder and real
`hdiutil`, with no app signing credentials.

```bash
bash .claude/skills/verify/release-dmg-busy.sh /absolute/path/to/bundle_dmg --baseline
bash .claude/skills/verify/release-dmg-busy.sh /absolute/path/to/bundle_dmg
```

Expect the baseline to fail with `Resource busy`, exit 16 and zero output
DMGs. Expect the fixed run to create and verify one DMG with exit 0. Save both
outputs. Use the signed release build below to verify notarization.

## Signed release build

Dispatch the Release workflow on the exact candidate ref with `publish=false`.
Both macOS jobs must report an `Accepted` Apple notarization result and zero exit
codes for stapler validation and Gatekeeper assessment before artifact collection.
Save the run URL and both jobs' validation output.

On macOS, set `VERSION` to the package version and `ASSETS` to a fresh absolute
directory. Download both desktop artifacts into it:

```bash
gh run download "$RUN_ID" --name desktop-darwin-arm64 --dir "$ASSETS"
gh run download "$RUN_ID" --name desktop-darwin-x64 --dir "$ASSETS"
```

For a published release audit, get the files instead with
`gh release download "v$VERSION" --pattern 'HyperNeo_*_darwin-*' --dir "$ASSETS"`.
Run the same audit on the downloaded files:

```bash
set -e
for arch in darwin-arm64 darwin-x64; do
  prefix="HyperNeo_${VERSION}_${arch}"
  test -f "$ASSETS/$prefix.dmg"
  test -f "$ASSETS/$prefix.app.zip"
  bash packages/desktop/verify-macos-dmg.sh "$ASSETS/$prefix.dmg"
  (cd "$ASSETS" && shasum -a 256 -c "${prefix}_SHA256SUMS.txt")
  ditto -x -k "$ASSETS/$prefix.app.zip" "$ASSETS/unpacked/$arch"
  xcrun stapler validate "$ASSETS/unpacked/$arch/HyperNeo.app"
done
```

Expect two accepted DMGs, two valid app tickets, and four successful checksum
lines. This audit uses downloaded bytes and does not launch or install the app.
