# Prepare the published desktop driver

Run from a clean macOS worktree at the candidate ref. Use the same entry point
as the desktop build to fetch and stage the release.

```bash
bash packages/desktop/prepare-cua-driver.sh
bash packages/desktop/prepare-cua-driver.sh --verify packages/desktop/src-tauri/binaries/cua-driver
lipo -archs packages/desktop/src-tauri/binaries/cua-driver
```

Record both script exit codes and the architecture count. Preparation must
verify the published archive and install the binary and both license files.
The second invocation must verify the installed binary, and the architecture
list must include both arm64 and x86_64.

For the signed host smoke, follow [the private channel
journey](desktop-driver-private-channel.md) using the same published archive.
