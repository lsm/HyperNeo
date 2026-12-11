#!/bin/bash
set -eu
cd "$(dirname "$0")"
run=$(cd "$(mktemp -d)" && pwd -P)
app="$run/RestartFixture.app"
events="$app/Contents/MacOS/events"
mkdir -p "$app/Contents/MacOS"
cleanup() {
    if [[ -f "$events" ]]; then
        while read -r event pid; do
            if [[ "$event" == started ]] && [[ $(ps -p "$pid" -o comm=) == "$app/Contents/MacOS/fixture" ]]; then
                kill "$pid"
            fi
        done < "$events"
    fi
    rm -rf "$run"
}
trap cleanup EXIT
cat > "$app/Contents/Info.plist" <<PLIST
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.hyperneo.fixture.restart.p$$</string>
<key>CFBundleExecutable</key><string>fixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
clang -framework AppKit -x objective-c -o "$app/Contents/MacOS/fixture" - <<'OBJC'
#import <AppKit/AppKit.h>
#import <unistd.h>
static void record(const char *event) {
    NSString *path = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/MacOS/events"];
    FILE *file = fopen(path.fileSystemRepresentation, "a");
    if (!file) exit(1);
    fprintf(file, "%s %d\n", event, getpid());
    fclose(file);
}
@interface Fixture : NSObject <NSApplicationDelegate>
@end
@implementation Fixture
- (void)applicationDidFinishLaunching:(NSNotification *)note { record("started"); }
- (void)applicationWillTerminate:(NSNotification *)note {
    usleep(400000);
    record("finished");
}
@end
int main(void) {
    Fixture *delegate = [Fixture new];
    NSApplication.sharedApplication.delegate = delegate;
    [NSApp run];
}
OBJC
wait_events() {
    for ((i = 0; i < 300; i++)); do
        if [[ -f "$events" ]] && [[ $(wc -l < "$events") -ge $1 ]]; then return; fi
        sleep 0.1
    done
    return 1
}
"$app/Contents/MacOS/fixture" &
wait_events 1
../restart-macos.py "$(awk 'NR==1 {print $2}' "$events")" "$app"
wait_events 3
cat "$events"
awk 'NR==1 {old=$2} NR==2 && $1=="finished" && $2==old {done=1}
     NR==3 && $1=="started" && $2!=old && done {ok=1} END {exit !ok}' "$events"
