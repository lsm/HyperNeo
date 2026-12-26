#!/bin/bash
# A new install opens in black & white; an install that predates the palette stays Apricot.
# Usage: with-run.sh bash .claude/skills/verify/palette-install.sh <port>
set -euo pipefail
PORT=${1:?usage: palette-install.sh <port>}
: "${RUN:?run this under with-run.sh}"
HERE=$(cd "$(dirname "$0")" && pwd)

"$HERE/launch.sh" "$PORT" "$RUN"
node "$HERE/palette-install-web.mjs" "$PORT" "$RUN" mono new-install

"$HERE/stop.sh" "$RUN"
sqlite3 "$RUN/data/daemon.db" \
  "UPDATE global_settings SET settings = json_remove(settings, '\$.defaultPalette') WHERE id = 1"
"$HERE/launch.sh" "$PORT" "$RUN"
node "$HERE/palette-install-web.mjs" "$PORT" "$RUN" apricot existing-install /neo mono
node "$HERE/palette-install-web.mjs" "$PORT" "$RUN" apricot existing-install-workspace /settings
