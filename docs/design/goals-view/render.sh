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
render desktop-list 1280,940
render desktop-goal 1280,940
render desktop-question 1280,940
render phone-web 1470,1010
render ipad 1228,1008
render ios 1000,1010
