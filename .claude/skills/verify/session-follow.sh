#!/bin/zsh
# Usage: .claude/skills/verify/session-follow.sh [port] [mockPort]
set -u
cd "${0:A:h}/../../.."
PORT=${1:-9533}
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")
trap '.claude/skills/verify/stop.sh "$RUN" >/dev/null 2>&1; rm -rf "$RUN"' EXIT
VERIFY_MOCK_PORT=${2:-8731} .claude/skills/verify/launch.sh "$PORT" "$RUN" | tail -1
export VERIFY_PORT=$PORT HYPERNEO_DATA_DIR="$RUN/data"
for session in claude-desktop:local_missing codex-desktop:missing; do
  echo "follow $session"
  bun .claude/skills/verify/rpc.ts neo.session.follow "{\"session\":\"$session\"}"
done
echo "operations"
bun .claude/skills/verify/rpc.ts operations.list '{}' | grep -o '"neo.session.follow"\|"work.remoteControl"' | sort -u
