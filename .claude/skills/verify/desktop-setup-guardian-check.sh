#!/bin/bash
set -euo pipefail

pid=${1:?Pass the PID of the isolated Desktop app}
expect=${2:?Pass polling or idle}
case "$expect" in
    polling|idle) ;;
    *) exit 2 ;;
esac

deadline=$((SECONDS + 5))
seen=""
while (( SECONDS < deadline )); do
    if helper=$(pgrep -P "$pid" -f 'hyperneo-locked-use --setup-status$'); then
        seen="$seen$helper"$'\n'
    else
        status=$?
        [[ "$status" == 1 ]] || exit "$status"
    fi
    sleep 0.02
done
kill -0 "$pid"
count=$(printf '%s' "$seen" | awk 'NF && !seen[$0]++ { count++ } END { print count+0 }')
printf 'guardian_status_children=%s expected=%s\n' "$count" "$expect"
if [[ "$expect" == polling ]]; then
    test "$count" -gt 0
else
    test "$count" -eq 0
fi
