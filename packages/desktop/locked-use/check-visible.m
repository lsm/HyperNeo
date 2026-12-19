// Puts the guardian's real cover over a real window and reads whether macOS still
// counts that window as visible. Apps such as Chrome stop drawing when it does not.
#import <AppKit/AppKit.h>

@interface SmallScreen : NSObject
@property(nonatomic) NSRect frame;
+ (NSArray<SmallScreen *> *)screens;
@end

static SmallScreen *screen;

@implementation SmallScreen
+ (NSArray<SmallScreen *> *)screens { return @[ screen ]; }
- (NSRect)convertRectToBacking:(NSRect)rect { return rect; }
@end

@interface SmallWindow : NSWindow
- (instancetype)initWithContentRect:(NSRect)rect styleMask:(NSWindowStyleMask)style
                            backing:(NSBackingStoreType)backing defer:(BOOL)defer screen:(id)target;
@end

@implementation SmallWindow
- (instancetype)initWithContentRect:(NSRect)rect styleMask:(NSWindowStyleMask)style
                            backing:(NSBackingStoreType)backing defer:(BOOL)defer screen:(id)target {
    rect.origin = [target frame].origin;
    return [super initWithContentRect:rect styleMask:style backing:backing defer:defer screen:nil];
}
@end

@interface NoWallpaper : NSObject
@property NSNotificationCenter *notificationCenter;
+ (instancetype)sharedWorkspace;
- (NSURL *)desktopImageURLForScreen:(id)target;
@end

@implementation NoWallpaper
+ (instancetype)sharedWorkspace { return [self new]; }
- (NSURL *)desktopImageURLForScreen:(id)target { return nil; }
@end

#define NSScreen SmallScreen
#define NSWindow SmallWindow
#define NSWorkspace NoWallpaper
#define main guardianMain
#include "guardian.m"
#undef main
#undef NSWindow

static void settle(void) {
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:1.5];
    while (until.timeIntervalSinceNow > 0) {
        NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:until
                                              inMode:NSDefaultRunLoopMode dequeue:YES];
        if (event) [NSApp sendEvent:event];
    }
}

static BOOL visible(NSWindow *window) { return (window.occlusionState & NSWindowOcclusionStateVisible) != 0; }

static BOOL solid(NSView *view) {
    NSInteger width = (NSInteger)view.bounds.size.width, height = (NSInteger)view.bounds.size.height;
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
        pixelsWide:width pixelsHigh:height bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
        colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:width * 4 bitsPerPixel:32];
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
    [view drawRect:view.bounds];
    [NSGraphicsContext restoreGraphicsState];
    for (NSInteger pixel = 0; pixel < width * height; pixel++) {
        if (bitmap.bitmapData[pixel * 4 + 3] != 255) return NO;
    }
    return YES;
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication].activationPolicy = NSApplicationActivationPolicyAccessory;
        [NSApp finishLaunching];
        NSRect frame = NSMakeRect(80, 80, 240, 160);
        NSWindow *page = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                                       backing:NSBackingStoreBuffered defer:NO];
        page.backgroundColor = NSColor.whiteColor;
        page.level = NSFloatingWindowLevel;
        [page orderFrontRegardless];
        settle();
        BOOL before = visible(page);

        // Control: an opaque window must hide the page, or this Mac cannot measure the cover.
        NSWindow *opaque = [[NSWindow alloc] initWithContentRect:NSInsetRect(frame, -20, -20)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        opaque.level = CGShieldingWindowLevel() + 1;
        [opaque orderFrontRegardless];
        settle();
        BOOL control = visible(page);
        [opaque orderOut:nil];
        settle();

        screen = [SmallScreen new];
        screen.frame = NSInsetRect(frame, -20, -20);
        Guardian *guardian = [Guardian new];
        [guardian cover];
        settle();
        NSWindow *cover = guardian.covers.firstObject;
        BOOL under = visible(page);
        BOOL hides = solid(cover.contentView) && cover.alphaValue == 1 && cover.backgroundColor.alphaComponent > 0.99;
        printf("page visible before=%d under_opaque=%d under_cover=%d cover_solid=%d\n", before, control, under, hides);
        return before && !control && under && hides ? 0 : 1;
    }
}
