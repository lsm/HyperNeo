#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
run="$(mktemp -d)"
trap 'rm -rf "$run"' EXIT
clang -fobjc-arc -Wall -Werror -framework AppKit -framework ApplicationServices \
    -framework IOKit -framework Security -framework ImageIO -o "$run/check-visible" check-visible.m
status=0
"$run/check-visible" || status=$?
printf 'guardian cover visibility check exit=%d\n' "$status"
exit "$status"
