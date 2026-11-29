#!/bin/sh
# Renders each frame of mockups.html to a PNG beside it. Needs Google Chrome.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
chrome=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
render() {
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size="$2" --screenshot="$dir/$1.png" "file://$dir/mockups.html#$1" 2>/dev/null
  echo "$1.png $(wc -c <"$dir/$1.png") bytes"
}
render desktop-list 1280,800
render desktop-goal 1280,800
render desktop-question 1280,800
render phone-web 1330,930
render ipad 1228,868
render ios 900,930
