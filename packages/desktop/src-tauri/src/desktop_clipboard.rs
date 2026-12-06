use objc2::rc::{autoreleasepool, Retained};
use objc2_app_kit::NSPasteboard;
use serde_json::{json, Value};
use std::cmp::Ordering;

pub(super) fn tracks(tool: &str) -> bool {
    matches!(tool, "click" | "press_key")
}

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

/// Sample at the driver reply. macOS change counts do not identify the writer.
pub(super) fn observe(before: Option<isize>, reply: Option<&Value>) -> Value {
    if !reply.is_some_and(|body| {
        body["isError"] != true && body["structuredContent"]["effect"] != "refused"
    }) {
        return json!("unverifiable");
    }
    autoreleasepool(|_| {
        let before = before?;
        let board = pasteboard()?;
        let after = board.changeCount();
        match after.cmp(&before) {
            Ordering::Less => None,
            Ordering::Equal => Some(json!({"changed": false, "byte_length": null, "type": null})),
            Ordering::Greater => {
                let (byte_length, kind) = metadata(&board, after)?;
                Some(json!({"changed": true, "byte_length": byte_length, "type": kind}))
            }
        }
    })
    .unwrap_or_else(|| json!("unverifiable"))
}

fn metadata(
    board: &NSPasteboard,
    change_count: isize,
) -> Option<(Option<usize>, Option<&'static str>)> {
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
    (board.changeCount() == change_count).then_some((byte_length, kind))
}

pub(super) fn status() -> Option<Value> {
    autoreleasepool(|_| {
        let board = pasteboard()?;
        let change_count = board.changeCount();
        let (byte_length, kind) = metadata(&board, change_count)?;
        Some(json!({"change_count": change_count, "byte_length": byte_length, "type": kind}))
    })
}
