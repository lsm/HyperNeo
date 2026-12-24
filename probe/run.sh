set -u
mode=$1; W=$PWD/probe; P=$RUNNER_TEMP/prof; mkdir -p $P/extensions
if [ $mode = chrome ]; then
  u=$(curl -s https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json | jq -r '.channels.Stable.downloads.chrome[]|select(.platform=="mac-arm64").url')
  curl -sL -o c.zip "$u"; unzip -q c.zip -d $RUNNER_TEMP
  A="$RUNNER_TEMP/chrome-mac-arm64/Google Chrome for Testing.app"
  (cd $W/web && python3 -m http.server 18931 --bind 127.0.0.1 >/dev/null 2>&1 &)
  swiftc $W/p.swift -o p
  open -n -a "$A" --args --user-data-dir=$P --no-first-run --no-default-browser-check --force-renderer-accessibility --load-extension=$W/ext-one,$W/ext-two http://127.0.0.1:18931/
  sleep 15
  pid=$(pgrep -f "MacOS/Google Chrome for Testing .*$P" | head -1); ./p $pid
  screencapture -x shot.png; exit 0
fi
curl -sL -o ff.dmg "https://download.mozilla.org/?product=firefox-devedition-latest-ssl&os=osx&lang=en-US"
hdiutil attach -nobrowse -readonly -mountpoint $RUNNER_TEMP/mnt ff.dmg >/dev/null; cp -R "$RUNNER_TEMP/mnt/Firefox Developer Edition.app" $RUNNER_TEMP/
ID='{d634138d-c276-4fc8-924b-40a0ea21d284}'
if [ $mode = real ]; then curl -sL -o "$P/extensions/$ID.xpi" https://addons.mozilla.org/firefox/downloads/file/5408630/1password_x_password_manager-8.12.50.20.xpi
else (cd $W/ext-one && zip -qr "$P/extensions/$ID.xpi" .); fi
(cd $W/ext-two && zip -qr "$P/extensions/other@example.org.xpi" .)
cat > $P/user.js <<'U'
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.autoDisableScopes", 0);
user_pref("extensions.startupScanScopes", 15);
user_pref("extensions.originControls.grantByDefault", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("termsofuse.bypassNotification", true);
user_pref("browser.preonboarding.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("startup.homepage_welcome_url", "");
user_pref("app.update.enabled", false);
U
(cd $W/web && python3 -m http.server 18931 --bind 127.0.0.1 >/dev/null 2>&1 &)
swiftc $W/p.swift -o p
open -n -a "$RUNNER_TEMP/Firefox Developer Edition.app" --args -no-remote -profile $P http://127.0.0.1:18931/
sleep 15
[ $mode = real ] && { open -a "$RUNNER_TEMP/Firefox Developer Edition.app" --args -profile $P http://127.0.0.1:18931/; }
pid=$(pgrep -f "MacOS/firefox.*$P" | head -1); ./p $pid
grep -o 'webextensions.uuids.*' $P/prefs.js
screencapture -x shot.png
