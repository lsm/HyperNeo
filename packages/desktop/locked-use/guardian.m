// Locked Use guardian. HyperNeo Desktop starts it while the screen is locked.
// It covers every display, asks the signed authorization plugin for a one-time
// unlock, keeps the display awake so the cover stays visible, and locks the screen
// again on local input, stdin EOF, "stop", or when no stdin line arrives for argv[1] seconds. Its stdout reports: covered <n>, unlocked, ending, ended <reason>.
// While Touch ID can unlock, the login window hides its password field, so the guardian
// also clicks the lock screen's prompt label to bring the field back before submitting.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <Security/Security.h>
#include <dlfcn.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include "cover-view.h"
#include "cover-wallpaper.h"

static NSString *const OwnerRequirement =
    @"anchor apple generic and identifier \"io.hyperneo.app\" and certificate leaf[subject.OU] = \"P5R65T296V\"";

static BOOL screenLocked(void) {
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    return [session[@"CGSSessionScreenIsLocked"] boolValue];
}

static void lockScreen(void) {
    void *login = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY);
    void (*lock)(void) = login ? (void (*)(void))dlsym(login, "SACLockScreenImmediate") : NULL;
    if (lock) lock();
}

static BOOL pluginInstalled(void) {
    CFDictionaryRef definition = NULL;
    if (AuthorizationRightGet("system.login.screensaver", &definition) != errAuthorizationSuccess) return NO;
    NSDictionary *rule = CFBridgingRelease(definition);
    return [rule[@"rule"] isKindOfClass:NSArray.class] && [rule[@"rule"] containsObject:@"io.hyperneo.locked-use.unlock"]
        && AuthorizationRightGet("io.hyperneo.locked-use.unlock", NULL) == errAuthorizationSuccess;
}

static BOOL ownerIsHyperNeo(pid_t pid) {
    SecCodeRef code = NULL;
    SecRequirementRef requirement = NULL;
    BOOL trusted = SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)@{(__bridge id)kSecGuestAttributePid : @(pid)},
                                                  kSecCSDefaultFlags, &code) == errSecSuccess
        && SecRequirementCreateWithString((__bridge CFStringRef)OwnerRequirement, kSecCSDefaultFlags, &requirement) == errSecSuccess
        && SecCodeCheckValidity(code, kSecCSStrictValidate, requirement) == errSecSuccess;
    if (requirement) CFRelease(requirement);
    if (code) CFRelease(code);
    return trusted;
}

static void say(NSString *line) {
    printf("%s\n", line.UTF8String);
    fflush(stdout);
}

static AXUIElementRef find(AXUIElementRef item, NSString *identifier, int depth, NSMutableString *trace) {
    if (depth > 12) return NULL;
    CFTypeRef value = NULL;
    AXError identifierError = AXUIElementCopyAttributeValue(item, kAXIdentifierAttribute, &value);
    [trace appendFormat:@" id:%d", identifierError];
    if (identifierError == kAXErrorSuccess) {
        BOOL match = [(__bridge NSString *)value isEqualToString:identifier];
        CFRelease(value);
        if (match) return (AXUIElementRef)CFRetain(item);
    }
    CFArrayRef children = NULL;
    AXError childrenError = AXUIElementCopyAttributeValue(item, kAXChildrenAttribute, (CFTypeRef *)&children);
    [trace appendFormat:@" children:%d", childrenError];
    if (childrenError != kAXErrorSuccess) return NULL;
    AXUIElementRef found = NULL;
    for (CFIndex i = 0; !found && i < CFArrayGetCount(children); i++) {
        found = find(CFArrayGetValueAtIndex(children, i), identifier, depth + 1, trace);
    }
    CFRelease(children);
    return found;
}

static void collect(AXUIElementRef item, int depth, NSMutableArray *nodes) {
    if (depth > 12) return;
    [nodes addObject:(__bridge id)item];
    CFArrayRef children = NULL;
    if (AXUIElementCopyAttributeValue(item, kAXChildrenAttribute, (CFTypeRef *)&children) != kAXErrorSuccess) return;
    for (id child in (__bridge NSArray *)children) collect((__bridge AXUIElementRef)child, depth + 1, nodes);
    CFRelease(children);
}

static NSString *text(id item, CFStringRef attribute) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue((__bridge AXUIElementRef)item, attribute, &value) != kAXErrorSuccess) return nil;
    id object = CFBridgingRelease(value);
    return [object isKindOfClass:NSString.class] ? object : nil;
}

static CGRect frameOf(id item) {
    CFTypeRef position = NULL, extent = NULL;
    CGRect frame = CGRectZero;
    BOOL known = AXUIElementCopyAttributeValue((__bridge AXUIElementRef)item, kAXPositionAttribute, &position) == kAXErrorSuccess
        && AXUIElementCopyAttributeValue((__bridge AXUIElementRef)item, kAXSizeAttribute, &extent) == kAXErrorSuccess
        && AXValueGetValue(position, kAXValueCGPointType, &frame.origin) && AXValueGetValue(extent, kAXValueCGSizeType, &frame.size);
    if (position) CFRelease(position);
    if (extent) CFRelease(extent);
    return known ? frame : CGRectNull;
}

// While Touch ID can unlock, the login window shows only "Touch ID or Enter Password" and keeps
// the password field out of its tree. Find that prompt: the one unnamed label just below the one
// focused user. Anything else, or more than one of either, is not clicked.
static NSString *findPrompt(AXUIElementRef app, NSMutableString *trace, CGPoint *point) {
    NSMutableArray *nodes = [NSMutableArray array];
    collect(app, 0, nodes);
    NSUInteger secure = 0, users = 0;
    CGRect user = CGRectNull;
    for (id item in nodes) {
        secure += [text(item, kAXSubroleAttribute) isEqualToString:(__bridge NSString *)kAXSecureTextFieldSubrole];
        if ([text(item, kAXIdentifierAttribute) isEqualToString:@"FocusedUser"]) users++, user = frameOf(item);
    }
    [trace appendFormat:@" nodes=%lu secure=%lu users=%lu", (unsigned long)nodes.count, (unsigned long)secure, (unsigned long)users];
    if (users != 1 || CGRectIsNull(user)) return @"no_user";
    NSMutableArray *prompts = [NSMutableArray array];
    CGRect prompt = CGRectNull;
    for (id item in nodes) {
        if (![text(item, kAXRoleAttribute) isEqualToString:(__bridge NSString *)kAXStaticTextRole]
            || text(item, kAXIdentifierAttribute).length) continue;
        CGRect frame = frameOf(item);
        if (CGRectIsNull(frame)) continue;
        CGFloat gap = CGRectGetMinY(frame) - CGRectGetMaxY(user), offset = fabs(CGRectGetMidX(frame) - CGRectGetMidX(user));
        if (gap < 0 || gap > 120 || offset > 240) continue;
        [prompts addObject:item];
        prompt = frame;
    }
    [trace appendFormat:@" prompts=%lu", (unsigned long)prompts.count];
    if (prompts.count != 1) return @"no_prompt";
    *point = CGPointMake(CGRectGetMidX(prompt), CGRectGetMidY(prompt));
    return nil;
}

// Clicks the prompt at its screen point, posting the events at the HID tap the way a physical
// click reaches the lock screen; the lock screen ignores events posted to loginwindow alone.
// The events carry this process as their source, never the HID system's source 0, so the
// guardian's owner-input tap cannot mistake them for the owner. Nothing is typed.
static void clickPrompt(CGPoint point) {
    for (NSNumber *type in @[ @(kCGEventLeftMouseDown), @(kCGEventLeftMouseUp) ]) {
        CGEventRef event = CGEventCreateMouseEvent(NULL, type.intValue, point, kCGMouseButtonLeft);
        CGEventSetIntegerValueField(event, kCGMouseEventClickState, 1);
        CGEventPost(kCGHIDEventTap, event);
        CFRelease(event);
    }
}

@interface Guardian : NSObject
@property(nonatomic) NSMutableArray<NSWindow *> *covers;
@property(nonatomic) BOOL armed, allowAnswered, unlocked, ending;
@property BOOL ownerInput;
@property(nonatomic) BOOL axTrusted, pluginRequestSeen;
@property(nonatomic) int listener;
@property(nonatomic) dispatch_source_t listening;
@property(nonatomic, copy) NSString *socketPath;
@property(nonatomic) pid_t ownerPID;
@property(nonatomic) NSMutableString *unlockTrace;
@end

@implementation Guardian

- (void)loadWallpaperForScreen:(NSScreen *)screen window:(NSWindow *)window {
    NSTimeInterval deadline = NSProcessInfo.processInfo.systemUptime + 2;
    NSURL *url = [NSWorkspace.sharedWorkspace desktopImageURLForScreen:screen];
    if (!url) return;
    CGSize pixels = [screen convertRectToBacking:screen.frame].size;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (NSProcessInfo.processInfo.systemUptime >= deadline) return;
        CGImageRef image;
        @autoreleasepool {
            image = decodeWallpaper(url, pixels);
        }
        if (!image) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!self.ending && [self.covers containsObject:window]
                && NSProcessInfo.processInfo.systemUptime < deadline) {
                CoverView *view = (CoverView *)window.contentView;
                view.wallpaper = [[NSImage alloc] initWithCGImage:image size:NSZeroSize];
                view.needsDisplay = YES;
            }
            CGImageRelease(image);
        });
    });
}

- (void)cover {
    NSArray<NSScreen *> *screens = NSScreen.screens;
    if (!screens.count) return [self end:@"cover_mismatch"];
    NSArray<NSWindow *> *previous = self.covers ?: @[];
    self.covers = [NSMutableArray arrayWithArray:previous];
    for (NSScreen *screen in screens) {
        NSRect content = screen.frame;
        // The initializer adds the supplied screen's origin.
        content.origin = NSZeroPoint;
        NSWindow *window = [[NSWindow alloc] initWithContentRect:content styleMask:NSWindowStyleMaskBorderless
                                                         backing:NSBackingStoreBuffered defer:NO screen:screen];
        if (!window) return [self end:@"cover_mismatch"];
        window.releasedWhenClosed = NO;
        // macOS tells apps under an opaque window that they are hidden. Chrome then stops drawing and
        // the worker reads a blank page. CoverView still paints every pixel solid.
        window.backgroundColor = [coverBlue() colorWithAlphaComponent:0.995];
        window.opaque = NO;
        window.level = CGShieldingWindowLevel() + 1;
        window.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorStationary
            | NSWindowCollectionBehaviorFullScreenAuxiliary;
        window.ignoresMouseEvents = YES;
        window.canHide = NO;
        window.sharingType = NSWindowSharingNone;
        CoverView *view = [[CoverView alloc] initWithFrame:content];
        window.contentView = view;
        [self.covers addObject:window];
        [window orderFrontRegardless];
        if (!NSEqualRects(window.frame, screen.frame)) return [self end:@"cover_mismatch"];
    }
    for (NSWindow *window in previous) [window orderOut:nil];
    [self.covers removeObjectsInRange:NSMakeRange(0, previous.count)];
    say([NSString stringWithFormat:@"covered %lu", (unsigned long)self.covers.count]);
    NSImage *icon = self.ownerPID ? [NSRunningApplication runningApplicationWithProcessIdentifier:self.ownerPID].icon : nil;
    for (NSUInteger index = 0; index < screens.count; index++) {
        NSWindow *window = self.covers[index];
        CoverView *view = (CoverView *)window.contentView;
        view.icon = icon;
        view.needsDisplay = YES;
        [self loadWallpaperForScreen:screens[index] window:window];
    }
}

- (BOOL)listen {
    self.socketPath = [NSString stringWithFormat:@"/private/tmp/io.hyperneo.locked-use.%u.sock", getuid()];
    unlink(self.socketPath.fileSystemRepresentation);
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    strlcpy(address.sun_path, self.socketPath.fileSystemRepresentation, sizeof address.sun_path);
    self.listener = socket(AF_UNIX, SOCK_STREAM, 0);
    if (self.listener < 0 || bind(self.listener, (struct sockaddr *)&address, sizeof address)
        || chmod(address.sun_path, 0600) || listen(self.listener, 4)) return NO;
    dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, self.listener, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(source, ^{
        int client = accept(self.listener, NULL, NULL);
        if (client < 0) return;
        char request = 0;
        struct timeval deadline = {.tv_sec = 1};
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &deadline, sizeof deadline);
        BOOL requested = read(client, &request, 1) == 1 && request == '?';
        BOOL grant = requested && self.armed && !self.ending && !self.allowAnswered && !self.ownerInput;
        if (requested) self.pluginRequestSeen = YES;
        self.armed = NO;
        if (grant) self.allowAnswered = YES;
        if (write(client, grant ? "1" : "0", 1) == 1 && grant) say(@"allow_answered");
        close(client);
    });
    dispatch_resume(source);
    self.listening = source;
    return YES;
}

- (void)reportUnlockDiagnostics {
    if (!self.unlockTrace) return;
    say([NSString stringWithFormat:@"%@ plugin_request_seen=%d", self.unlockTrace, self.pluginRequestSeen]);
    self.unlockTrace = nil;
}

- (void)unlock {
    IOPMAssertionID wake = 0;
    IOReturn wakeResult = IOPMAssertionDeclareUserActivity(CFSTR("HyperNeo Locked Use"), kIOPMUserActiveLocal, &wake);
    NSRunningApplication *login = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.loginwindow"].firstObject;
    pid_t loginPID = login.processIdentifier;
    NSMutableString *trace = [NSMutableString stringWithFormat:@"unlock_diagnostics ax_trusted=%d loginwindow_pid=%d wake=%d",
                              self.axTrusted, loginPID, wakeResult];
    self.unlockTrace = trace;
    if (!login) return [self end:@"no_login_window"];
    AXUIElementRef app = AXUIElementCreateApplication(loginPID);
    AXError timeoutError = AXUIElementSetMessagingTimeout(app, 0.5);
    [trace appendFormat:@" messaging_timeout=%d", timeoutError];
    __block int tries = 0;
    [NSTimer scheduledTimerWithTimeInterval:0.2 repeats:YES block:^(NSTimer *timer) {
        if (self.ending || self.ownerInput) {
            [timer invalidate];
            CFRelease(app);
            return;
        }
        if (!screenLocked()) {
            [timer invalidate];
            CFRelease(app);
            self.unlocked = YES;
            [self reportUnlockDiagnostics];
            return say(@"unlocked");
        }
        if (++tries > 40) {
            [timer invalidate];
            CFRelease(app);
            return [self end:@"unlock_failed"];
        }
        if (self.allowAnswered || tries % 10 != 1) return;
        [trace appendFormat:@" try=%d field=[", tries];
        AXUIElementRef field = find(app, @"UserPasswordTextField", 0, trace);
        [trace appendFormat:@"] field_found=%d", field != NULL];
        if (!field) {
            CGPoint point = CGPointZero;
            NSString *missing = findPrompt(app, trace, &point);
            if (!missing && self.ownerInput) missing = @"owner_input";
            if (!missing) clickPrompt(point);
            [trace appendFormat:@" reveal=%@", missing ?: @"clicked"];
        }
        if (field) {
            AXError setError = AXUIElementSetAttributeValue(field, kAXValueAttribute, CFSTR("hyperneo-locked-use"));
            [trace appendFormat:@" set=%d", setError];
            if (setError == kAXErrorSuccess && !self.ownerInput) {
                self.armed = YES;
                [trace appendString:@" go=["];
                AXUIElementRef go = find(app, @"LUIBUTTON_GO", 0, trace);
                AXError actionError = AXUIElementPerformAction(go ?: field, go ? kAXPressAction : kAXConfirmAction);
                [trace appendFormat:@"] %@=%d", go ? @"press" : @"confirm", actionError];
                if (go) CFRelease(go);
            }
            CFRelease(field);
        }
    }];
}

- (void)end:(NSString *)reason {
    if (self.ending) return;
    self.ending = YES;
    if (self.unlocked) say(@"ending");
    self.armed = NO;
    unlink(self.socketPath.fileSystemRepresentation);
    BOOL locked = screenLocked();
    __block BOOL awaitingUnlock = self.allowAnswered && !self.unlocked && locked;
    NSTimeInterval started = NSProcessInfo.processInfo.systemUptime;
    const NSTimeInterval fadeDuration = 0.3;
    const NSTimeInterval fadeTick = 1.0 / 60;
    __block NSTimeInterval lockedSince = 0, fadeStarted = 0;
    if (!locked) lockScreen();
    NSTimer *release = [NSTimer scheduledTimerWithTimeInterval:fadeTick repeats:YES block:^(NSTimer *timer) {
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        NSTimeInterval elapsed = now - started;
        BOOL locked = screenLocked();
        if (elapsed >= 10) {
            for (NSWindow *window in self.covers) window.alphaValue = 1;
        } else {
            if (!fadeStarted) timer.fireDate = [NSDate dateWithTimeIntervalSinceNow:0.1];
            if (awaitingUnlock) {
                if (locked && elapsed < 5) return;
                lockScreen();
                awaitingUnlock = NO;
                return;
            }
            // The lock flag can precede the visible lock screen. Keep the covers through the handoff.
            if (!locked) {
                if (fadeStarted) {
                    for (NSWindow *window in self.covers) window.alphaValue = 1;
                    fadeStarted = 0;
                }
                if (lockedSince) lockScreen();
                lockedSince = 0;
                return;
            }
            if (!lockedSince) lockedSince = now;
            if (!fadeStarted) {
                if (now - lockedSince < 0.75 || elapsed + fadeDuration >= 10) return;
                fadeStarted = now;
                timer.fireDate = [NSDate dateWithTimeIntervalSinceNow:fadeTick];
                return;
            }
            CGFloat alpha = MAX(0, 1 - (now - fadeStarted) / fadeDuration);
            for (NSWindow *window in self.covers) window.alphaValue = alpha;
            if (alpha > 0) return;
        }
        [timer invalidate];
        [self reportUnlockDiagnostics];
        say([NSString stringWithFormat:@"ended %@%@", reason, locked ? @"" : @" relock_failed"]);
        exit(locked ? 0 : 3);
    }];
    release.fireDate = [NSDate dateWithTimeIntervalSinceNow:0.1];
}

- (void)ownerDidAct {
    if (self.ownerInput) return;
    self.ownerInput = YES;
    self.armed = NO;
    say(@"owner_input");
    dispatch_async(dispatch_get_main_queue(), ^{ [self end:@"local_input"]; });
}

@end

static CGEventRef onInput(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy;
    Guardian *guardian = (__bridge Guardian *)context;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput
        || CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID) == 0) {
        [guardian ownerDidAct];
    }
    return event;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        pid_t ownerPID = getppid();
        if (!ownerIsHyperNeo(ownerPID)) return say(@"ended untrusted_owner"), 2;
        if (argc == 2 && strncmp(argv[1], "--setup-", 8) == 0) {
            if (strcmp(argv[1], "--setup-accessibility") == 0) {
                AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{
                    (__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES
                });
            } else if (strcmp(argv[1], "--setup-input-monitoring") == 0) {
                CGRequestListenEventAccess();
            } else if (strcmp(argv[1], "--setup-status") != 0) {
                return 2;
            }
            printf("{\"installed\":%s,\"guardianAccessibility\":%s,\"guardianInputMonitoring\":%s}\n",
                   pluginInstalled() ? "true" : "false",
                   AXIsProcessTrusted() ? "true" : "false",
                   CGPreflightListenEventAccess() ? "true" : "false");
            return 0;
        }
        double seconds = argc > 1 ? atof(argv[1]) : 0;
        if (seconds <= 0) seconds = 60;
        NSMutableArray<NSString *> *refused = [NSMutableArray array];
        if (!pluginInstalled()) [refused addObject:@"not_installed"];
        if (!screenLocked()) [refused addObject:@"not_locked"];
        BOOL axTrusted = AXIsProcessTrusted();
        if (!axTrusted) [refused addObject:@"accessibility_required"];
        if (!CGPreflightListenEventAccess()) [refused addObject:@"input_monitoring_required"];
        if (refused.count) {
            say([NSString stringWithFormat:@"unlock_diagnostics ax_trusted=%d", axTrusted]);
            return say([@"ended " stringByAppendingString:[refused componentsJoinedByString:@" "]]), 2;
        }
        [NSApplication sharedApplication].activationPolicy = NSApplicationActivationPolicyAccessory;
        Guardian *guardian = [Guardian new];
        guardian.ownerPID = ownerPID;
        guardian.axTrusted = axTrusted;
        IOPMAssertionID awake = 0;
        IOPMAssertionCreateWithName(kIOPMAssertPreventUserIdleDisplaySleep, kIOPMAssertionLevelOn,
                                    CFSTR("HyperNeo Locked Use cover"), &awake);
        CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventKeyUp) | CGEventMaskBit(kCGEventFlagsChanged)
            | CGEventMaskBit(kCGEventLeftMouseDown) | CGEventMaskBit(kCGEventRightMouseDown)
            | CGEventMaskBit(kCGEventOtherMouseDown) | CGEventMaskBit(kCGEventMouseMoved)
            | CGEventMaskBit(kCGEventLeftMouseUp) | CGEventMaskBit(kCGEventRightMouseUp) | CGEventMaskBit(kCGEventOtherMouseUp)
            | CGEventMaskBit(kCGEventLeftMouseDragged) | CGEventMaskBit(kCGEventRightMouseDragged)
            | CGEventMaskBit(kCGEventOtherMouseDragged) | CGEventMaskBit(kCGEventScrollWheel);
        CFMachPortRef tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly,
                                             mask, onInput, (__bridge void *)guardian);
        if (!tap) return say(@"ended input_monitoring_required"), 2;
        CFRunLoopSourceRef tapSource = CFMachPortCreateRunLoopSource(NULL, tap, 0);
        [NSThread detachNewThreadWithBlock:^{
            CFRunLoopAddSource(CFRunLoopGetCurrent(), tapSource, kCFRunLoopCommonModes);
            CFRunLoopRun();
        }];
        if (![guardian listen]) return say(@"ended socket_failed"), 2;
        [guardian cover];
        [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidChangeScreenParametersNotification object:nil
                                                         queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
            (void)note;
            if (!guardian.ending) [guardian cover];
        }];
        [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:NSWorkspaceSessionDidResignActiveNotification object:nil
                                                                     queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
            (void)note;
            [guardian end:@"session_switched"];
        }];
        __block NSTimeInterval active = NSProcessInfo.processInfo.systemUptime;
        [NSTimer scheduledTimerWithTimeInterval:0.5 repeats:YES block:^(NSTimer *timer) {
            if (guardian.unlocked && !guardian.ending && screenLocked()) [guardian end:@"locked_elsewhere"];
            if (NSProcessInfo.processInfo.systemUptime - active > seconds) [guardian end:@"idle"];
            if (guardian.ending) [timer invalidate];
        }];
        dispatch_source_t input = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(input, ^{
            char buffer[64];
            ssize_t count = read(STDIN_FILENO, buffer, sizeof buffer);
            if (count <= 0 || memmem(buffer, (size_t)count, "stop", 4)) [guardian end:count <= 0 ? @"owner_gone" : @"stopped"];
            else active = NSProcessInfo.processInfo.systemUptime;
        });
        dispatch_resume(input);
        if (!guardian.ending) [guardian unlock];
        [NSApp run];
    }
    return 0;
}
