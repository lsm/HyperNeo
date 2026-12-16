use objc2::rc::{autoreleasepool, Retained};
use objc2::Message;
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
use objc2_foundation::NSString;
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

pub(super) fn tracks(tool: &str) -> bool {
    matches!(tool, "click" | "press_key")
}

fn pasteboard() -> Option<Retained<NSPasteboard>> {
    #[cfg(test)]
    {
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

#[derive(Clone, Copy)]
pub(super) struct Baseline {
    pub count: isize,
    empty: bool,
}

pub(super) fn baseline() -> Option<Baseline> {
    autoreleasepool(|_| {
        let board = pasteboard()?;
        let count = board.changeCount();
        let empty = board.types().is_some_and(|types| types.is_empty());
        (board.changeCount() == count).then_some(Baseline { count, empty })
    })
}

pub(super) fn proves_copy(observation: &Value) -> bool {
    observation["changed"] == true
        && observation["was_empty"] == true
        && observation["byte_length"]
            .as_u64()
            .is_some_and(|size| size > 0)
}

pub(super) fn clear_refusal(person_away: bool, approval: Option<&str>) -> Option<&str> {
    match approval {
        Some("allowed") => None,
        Some(reason) => Some(reason),
        None if person_away => None,
        None => Some("clipboard_person_present"),
    }
}

/// A card covers one secret-copy clear or one named save, at the count and destination it showed.
pub(super) fn approved(
    tool: &str,
    arguments: &Value,
    count: Option<isize>,
    shown: Option<&Path>,
    destination: Option<&Path>,
) -> Result<isize, &'static str> {
    let keys: Vec<&str> = arguments
        .as_object()
        .into_iter()
        .flat_map(|arguments| arguments.keys())
        .map(String::as_str)
        .filter(|key| *key != "pid" && !(cfg!(test) && key.starts_with("fixture_")))
        .collect();
    let covered = match tool {
        "clipboard_clear" => {
            keys == ["secret_copy"] && arguments["secret_copy"] == true && shown.is_none()
        }
        "clipboard_save" => keys == ["filename"] && shown.is_some() && shown == destination,
        _ => false,
    };
    if !covered {
        return Err("card_mismatch");
    }
    count
        .filter(|count| change_count() == Some(*count))
        .ok_or("clipboard_changed")
}

pub(super) fn clear(expected: Option<isize>) -> (bool, Option<Value>) {
    autoreleasepool(|_| {
        let (Some(board), Some(expected)) = (pasteboard(), expected) else {
            return (false, None);
        };
        let (sent, count) = clear_board(&board, expected);
        (
            sent,
            count.map(|count| json!({"change_count": count, "byte_length": null, "type": null})),
        )
    })
}

fn clear_board(board: &NSPasteboard, expected: isize) -> (bool, Option<isize>) {
    if board.changeCount() != expected {
        return (false, None);
    }
    let count = board.clearContents();
    let empty = count == expected + 1
        && board.types().is_some_and(|types| types.is_empty())
        && board.changeCount() == count;
    (true, empty.then_some(count))
}

fn valid_filename(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && name.len() <= 255
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

pub(super) fn save_destination(
    work_dir: Option<&Path>,
    name: Option<&str>,
) -> Result<PathBuf, &'static str> {
    let name = name
        .filter(|name| valid_filename(name))
        .ok_or("invalid_filename")?;
    let dir = work_dir
        .and_then(|dir| dir.canonicalize().ok())
        .ok_or("destination_unavailable")?;
    let path = dir.join(name);
    match path.symlink_metadata() {
        Ok(_) => Err("destination_exists"),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(path),
        Err(_) => Err("destination_unavailable"),
    }
}

pub(super) fn save(
    path: &Path,
    expected: Option<isize>,
    check_dispatch: impl Fn() -> Result<(), &'static str>,
) -> Result<usize, &'static str> {
    autoreleasepool(|_| {
        check_dispatch()?;
        let board = pasteboard().ok_or("unverifiable")?;
        let count = expected
            .filter(|count| board.changeCount() == *count)
            .ok_or("unverifiable")?;
        let data = format(&board)
            .and_then(|format| board.dataForType(&format))
            .filter(|bytes| !bytes.is_empty() && board.changeCount() == count)
            .ok_or("unverifiable")?;

        let mut file =
            tempfile::NamedTempFile::new_in(path.parent().ok_or("destination_unavailable")?)
                .map_err(|_| "clipboard_save_failed")?;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .and_then(|()| file.write_all(&data.to_vec()))
            .and_then(|()| file.as_file().sync_all())
            .map_err(|_| "clipboard_save_failed")?;
        check_dispatch()?;
        if board.changeCount() != count {
            return Err("unverifiable");
        }
        file.persist_noclobber(path)
            .map_err(|error| match error.error.kind() {
                ErrorKind::AlreadyExists => "destination_exists",
                _ => "clipboard_save_failed",
            })?;
        #[cfg(test)]
        if let Ok(argv) = std::fs::read_to_string(path.with_file_name("fixture-after-save.json")) {
            let argv: Vec<String> = serde_json::from_str(&argv).unwrap_or_default();
            if let Some((program, rest)) = argv.split_first() {
                let _ = std::process::Command::new(program).args(rest).status();
            }
        }
        match clear_board(&board, count) {
            (_, Some(_)) => Ok(data.len()),
            (true, None) => Err("clipboard_saved_clear_unverifiable"),
            (false, None) => Err("clipboard_saved_not_cleared"),
        }
    })
}

/// Sample at the driver reply. macOS change counts do not identify the writer.
pub(super) fn observe(before: Option<Baseline>, reply: Option<&Value>) -> Value {
    if !reply.is_some_and(|body| {
        body["isError"] != true && body["structuredContent"]["effect"] != "refused"
    }) {
        return json!("unverifiable");
    }
    autoreleasepool(|_| {
        let before = before?;
        let board = pasteboard()?;
        let after = board.changeCount();
        match after.cmp(&before.count) {
            Ordering::Less => None,
            Ordering::Equal => Some(json!({"changed": false, "byte_length": null, "type": null})),
            Ordering::Greater => {
                let (byte_length, kind) = metadata(&board, after)?;
                Some(json!({"count": after, "changed": true, "was_empty": before.empty, "byte_length": byte_length, "type": kind}))
            }
        }
    })
    .unwrap_or_else(|| json!("unverifiable"))
}

fn format(board: &NSPasteboard) -> Option<Retained<NSString>> {
    let types = board.types()?;
    let text = unsafe { NSPasteboardTypeString };
    if types.containsObject(text) {
        Some(text.retain())
    } else {
        types.firstObject()
    }
}

fn metadata(
    board: &NSPasteboard,
    change_count: isize,
) -> Option<(Option<usize>, Option<&'static str>)> {
    let format = format(board);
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
