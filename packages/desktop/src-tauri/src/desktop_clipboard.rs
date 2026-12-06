use objc2::rc::{autoreleasepool, Retained};
use objc2_app_kit::NSPasteboard;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::{sleep_until, Instant};

fn pasteboard() -> Option<Retained<NSPasteboard>> {
    #[cfg(test)]
    {
        use objc2_foundation::NSString;
        std::env::var("FIXTURE_PASTEBOARD")
            .ok()
            .map(|name| NSPasteboard::pasteboardWithName(&NSString::from_str(&name)))
    }
    #[cfg(not(test))]
    Some(NSPasteboard::generalPasteboard())
}

pub(super) fn change_count() -> Option<isize> {
    autoreleasepool(|_| pasteboard().map(|board| board.changeCount()))
}

pub(super) fn changed_since(before: isize) -> bool {
    autoreleasepool(|_| {
        let Some(board) = pasteboard() else {
            return false;
        };
        let after = board.changeCount();
        after > before
            && board.types().is_some_and(|types| !types.is_empty())
            && board.changeCount() == after
    })
}

pub(super) async fn observe_copy(before: Option<isize>, deadline: Instant) -> bool {
    let Some(before) = before else { return false };
    if changed_since(before) {
        return true;
    }
    // A web handler can update the clipboard just after the input reply.
    sleep_until(deadline.min(Instant::now() + Duration::from_millis(200))).await;
    changed_since(before)
}

pub(super) fn status() -> Option<Value> {
    autoreleasepool(|_| {
        let board = pasteboard()?;
        let change_count = board.changeCount();
        let format = board.types().and_then(|types| types.firstObject());
        let byte_length = format
            .as_ref()
            .and_then(|format| board.dataForType(format))
            .map(|data| data.length());
        let kind = format.map(|format| match format.to_string().as_str() {
            "public.utf8-plain-text" | "public.utf16-plain-text" | "public.text" => "text",
            "public.html" => "html",
            "public.rtf" => "rtf",
            "public.png" | "public.tiff" | "public.jpeg" => "image",
            "public.url" | "public.file-url" => "url",
            _ => "other",
        });
        (board.changeCount() == change_count).then(
            || json!({"change_count": change_count, "byte_length": byte_length, "type": kind}),
        )
    })
}
