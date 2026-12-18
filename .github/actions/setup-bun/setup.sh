#!/bin/bash
# Setup Bun - Simple bash-based installer with local caching
set -e

BUN_INSTALL="${HOME}/.bun"
BUN_BIN="${BUN_INSTALL}/bin"
# Git Bash on Windows runners reports MINGW*/MSYS*/CYGWIN* from uname -s and
# needs the .exe suffix plus native (backslash) paths wherever values escape
# to non-MSYS consumers (GITHUB_PATH, GITHUB_ENV, bun itself).
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) IS_WINDOWS="true"; BUN_EXE=".exe" ;;
    *)                     IS_WINDOWS="false"; BUN_EXE="" ;;
esac
BUN_PATH="${BUN_BIN}/bun${BUN_EXE}"
REQUESTED_VERSION="${BUN_VERSION:-latest}"

# Output helper
output() {
    echo "$1=$2" >> "$GITHUB_OUTPUT"
}

# Check if bun exists and get version
get_installed_version() {
    if [[ -x "$BUN_PATH" ]]; then
        "$BUN_PATH" --version 2>/dev/null || echo ""
    fi
}

# Resolve "latest" to actual version
resolve_version() {
    local version="$1"
    if [[ "$version" == "latest" ]]; then
        curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 "https://api.github.com/repos/oven-sh/bun/releases/latest" | grep -oP '"tag_name":\s*"bun-v\K[^"]+' || echo ""
    else
        echo "$version"
    fi
}

has_avx2() {
    case "$1" in
        linux) grep -q avx2 /proc/cpuinfo 2>/dev/null ;;
        darwin) [[ "$(sysctl -n hw.optional.avx2_0 2>/dev/null)" == "1" ]] ;;
        windows) pwsh -NoProfile -NonInteractive -Command \
            'if ([System.Runtime.Intrinsics.X86.Avx2]::IsSupported) { exit 0 }; exit 1' 2>/dev/null ;;
    esac
}

# npm dist.integrity for the official Bun 1.5.0 archives, decoded to hex.
bun_npm_sha512() {
    case "$1" in
        bun-darwin-aarch64)     echo e13c4061909f55871b8d62d20894079d21f2e8c3be5dc55eca7b60b8a6225197ee62c40055bdccd2eacb6f87ba1a4528b0beabde17db654c2f8ca4e21b7b8d35 ;;
        bun-darwin-x64)         echo f3d19f944bf96f23d5e89eb3f99c6ed25e873b1a0da7af5b6358037b3369f42c636f53b2f991dff3ef57ace7c474fc60008b4a1ac401cda2531ad1dd15810946 ;;
        bun-darwin-x64-baseline) echo 22b8de16cf089ff428a2bca233bab1440f2e6af962b15621273954c80a6b423ff28629664efef8a063c6554ab27f75e2c537eba61fb4cd073702dfcaa47ba081 ;;
        bun-windows-x64)        echo f62097b5c3688747e96e3b6d07a79ed66da7009d913504966cbe205bd0d85b93507e7eb54f0c7fcb71371ede6f9720f978ddc329de4368d263921cbf219dfe16 ;;
        bun-windows-x64-baseline) echo dbfa1a5e2f68b08d371deb50781de7d96c9715a5395b7b0f09e333c966736fe9a26eb6aaebd110036365fde59a700e07d1d2c3d1571391a54fd19c264a9dff98 ;;
        bun-linux-x64)          echo 0f8d9d2902aa10918627b102487905f0157633f9d33fa6493ebd69d698772c7a3bf51e163e270b4437b077d3bbc8b467131131366af4df761e6d613c20d1c03e ;;
        bun-linux-x64-baseline) echo 22a29a3bcb18c942c7267a9f902edf77c531b540fdd96d3c5236d05c39a875ef1bd6fbb728e2f414aa37362b428bbe0db9ad7e44448c741048c9cd5f3c04c2bc ;;
        bun-linux-aarch64)      echo db0b82978bb30d1c8471c7bdd5870eff39f380224f1cd438b56a7cb40db886b7855b48d594ec28721359e2290f43bacb16e875dd9a675a3efaea6dc972b55885 ;;
        *) return 1 ;;
    esac
}

# Download and install bun
install_bun() {
    local version="$1"
    echo "Installing Bun v${version}..."

    # Detect architecture
    local arch
    case "$(uname -m)" in
        x86_64)  arch="x64" ;;
        aarch64) arch="aarch64" ;;
        arm64)   arch="aarch64" ;;
        *)       echo "Unsupported architecture: $(uname -m)"; exit 1 ;;
    esac

    # Detect OS
    local os
    case "$(uname -s)" in
        Linux)  os="linux" ;;
        Darwin) os="darwin" ;;
        MINGW*|MSYS*|CYGWIN*) os="windows" ;;
        *)      echo "Unsupported OS: $(uname -s)"; exit 1 ;;
    esac

    # Use the baseline x64 build when AVX2 support cannot be confirmed.
    local avx2=""
    if [[ "$arch" == "x64" ]]; then
        if has_avx2 "$os"; then
            avx2="true"
        else
            avx2="false"
        fi
    fi

    local package="bun-${os}-${arch}"
    if [[ "$avx2" == "false" ]]; then
        package="${package}-baseline"
    fi
    local url="https://github.com/oven-sh/bun/releases/download/bun-v${version}/${package}.zip"

    # Download and extract
    local tmpdir=$(mktemp -d)
    local zipfile="${tmpdir}/bun.zip"

    # Git Bash does not ship unzip; fall back to 7z (preinstalled on GitHub
    # Windows runners) and then to PowerShell's Expand-Archive with native paths.
    echo "Downloading from: $url"
    if ! curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 -o "$zipfile" "$url"; then
        [[ "$version" == "1.5.0" ]] || return 1
        local sha512
        sha512=$(bun_npm_sha512 "$package") || return 1
        local archive="${tmpdir}/bun.tgz"
        local checksum=(sha512sum)
        if [[ "$os" == "darwin" ]]; then
            if command -v gsha512sum >/dev/null 2>&1; then
                checksum=(gsha512sum)
            else
                checksum=(shasum -a 512)
            fi
        fi
        echo "GitHub download failed; trying the pinned Bun package from npm"
        curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 -o "$archive" \
            "https://registry.npmjs.org/@oven/${package}/-/${package}-${version}.tgz"
        printf '%s  %s\n' "$sha512" "$archive" | "${checksum[@]}" --check
        tar -xzf "$archive" -C "$tmpdir" "package/bin/bun${BUN_EXE}"
    elif command -v unzip >/dev/null 2>&1; then
        unzip -o -q "$zipfile" -d "$tmpdir"
    elif command -v 7z >/dev/null 2>&1; then
        7z x -y -bd -o"$tmpdir" "$zipfile" >/dev/null
    elif command -v powershell >/dev/null 2>&1; then
        local win_zipfile win_tmpdir
        win_zipfile=$(cygpath -w "$zipfile")
        win_tmpdir=$(cygpath -w "$tmpdir")
        powershell -NoProfile -Command \
            "Expand-Archive -LiteralPath '$win_zipfile' -DestinationPath '$win_tmpdir' -Force"
    else
        echo "Error: No unzip tool available (unzip, 7z, or powershell)"
        exit 1
    fi

    # Find and install the bun binary
    local extracted_bun=$(find "$tmpdir" -name "bun${BUN_EXE}" -type f -executable | head -1)
    if [[ -z "$extracted_bun" ]]; then
        extracted_bun=$(find "$tmpdir" -name "bun${BUN_EXE}" -type f | head -1)
    fi

    if [[ -z "$extracted_bun" ]]; then
        echo "Error: Could not find bun binary in archive"
        exit 1
    fi

    mkdir -p "$BUN_BIN"
    mv "$extracted_bun" "$BUN_PATH"
    chmod +x "$BUN_PATH" || [[ "$IS_WINDOWS" == "true" ]]

    # Create bunx symlink (a copy on Windows; MSYS ln -s would copy without
    # the .exe suffix, which Windows cannot execute)
    if [[ "$IS_WINDOWS" == "true" ]]; then
        cp -f "$BUN_PATH" "${BUN_BIN}/bunx.exe"
    else
        ln -sf "$BUN_PATH" "${BUN_BIN}/bunx"
    fi

    # Cleanup
    rm -rf "$tmpdir"

    echo "Bun v${version} installed to $BUN_PATH"
}

# Main logic
main() {
    echo "Setting up Bun..."
    echo "Requested version: $REQUESTED_VERSION"
    echo "Install path: $BUN_INSTALL"

    # Resolve version
    local target_version
    if [[ "$REQUESTED_VERSION" == "latest" ]]; then
        target_version=$(resolve_version "latest")
        if [[ -z "$target_version" ]]; then
            echo "Warning: Could not resolve latest version, will use existing or fail"
        fi
        echo "Latest version: $target_version"
    else
        target_version="$REQUESTED_VERSION"
    fi

    # Check for existing installation
    local installed_version=$(get_installed_version)
    local cache_hit="false"

    if [[ -n "$installed_version" ]]; then
        echo "Found existing Bun: v${installed_version}"

        # For pinned versions, check if it matches
        if [[ "$REQUESTED_VERSION" != "latest" ]]; then
            if [[ "$installed_version" == "$target_version" ]]; then
                echo "Version matches, using cached installation"
                cache_hit="true"
            else
                echo "Version mismatch, reinstalling..."
                install_bun "$target_version"
            fi
        else
            # For "latest", use existing if we couldn't resolve or if it matches
            if [[ -z "$target_version" || "$installed_version" == "$target_version" ]]; then
                echo "Using existing installation"
                cache_hit="true"
            else
                echo "Newer version available, updating..."
                install_bun "$target_version"
            fi
        fi
    else
        # No existing installation
        if [[ -z "$target_version" ]]; then
            echo "Error: No existing Bun and could not resolve version"
            exit 1
        fi
        install_bun "$target_version"
    fi

    # Verify installation
    if [[ ! -x "$BUN_PATH" && "$IS_WINDOWS" != "true" ]]; then
        echo "Error: Bun installation failed"
        exit 1
    fi
    if [[ ! -f "$BUN_PATH" ]]; then
        echo "Error: Bun installation failed"
        exit 1
    fi

    local final_version=$("$BUN_PATH" --version)
    echo "Bun v${final_version} ready"

    # Add to PATH (native backslash path on Windows so non-MSYS steps —
    # PowerShell, cmd, and the runner itself — resolve it too)
    if [[ "$IS_WINDOWS" == "true" ]]; then
        cygpath -w "$BUN_BIN" >> "$GITHUB_PATH"
    else
        echo "${BUN_BIN}" >> "$GITHUB_PATH"
    fi

    # Set BUN_INSTALL_CACHE_DIR for package extraction
    # This is needed for bun install to have a writable tempdir
    local cache_dir="${BUN_INSTALL}/cache"
    mkdir -p "$cache_dir"
    if [[ "$IS_WINDOWS" == "true" ]]; then
        echo "BUN_INSTALL_CACHE_DIR=$(cygpath -w "$cache_dir")" >> "$GITHUB_ENV"
    else
        echo "BUN_INSTALL_CACHE_DIR=${cache_dir}" >> "$GITHUB_ENV"
    fi

    # Set outputs
    output "bun-version" "$final_version"
    output "bun-path" "$BUN_PATH"
    output "cache-hit" "$cache_hit"
}

main
