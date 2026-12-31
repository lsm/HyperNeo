use super::{
    aim::{self, Frame},
    channel::Channel,
    host::CardCompare,
    commitment::{commits, gate, label, page_decides, payment_facts, Effect, Input, Judged},
};
#[cfg(target_os = "macos")]
use core_foundation::{
    base::{CFType, TCFType},
    string::CFString,
};
#[cfg(target_os = "macos")]
use platform_macos::{
    ax::{bindings as ax, exact_target},
    capture, windows,
};
#[cfg(not(target_os = "macos"))]
use super::{document, native};
use serde_json::{json, Value};
use tokio::time::{timeout_at, Instant};

const HIDDEN: &str = "target_not_visible";
pub(super) const TARGET_READ_INCOMPLETE: &str = "target_read_incomplete";
/// How many nodes, and for how long, a read of the whole window may walk: one that checks several
/// tokens, or one for an element past the usual limit. A cut read proves nothing about secure
/// fields, and the driver cuts a read after one second unless told.
const WHOLE_WINDOW: u64 = 50_000;
const WHOLE_WINDOW_MS: u64 = 3_000;
const WHOLE_WINDOW_DEPTH: u64 = 60;
const PAYMENT_CHANGED: &str = "payment_changed";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Key {
    Return,
    Space,
}

pub(super) fn activation_key(tool: &str, args: &Value) -> Option<Key> {
    let key = args["key"].as_str().filter(|_| tool == "press_key")?;
    match key.to_ascii_lowercase().replace([' ', '-', '_'], "").as_str() {
        "return" | "enter" | "kpenter" | "numpadenter" => Some(Key::Return),
        "space" => Some(Key::Space),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
unsafe fn take(element: ax::AXUIElementRef) -> CFType {
    CFType::wrap_under_create_rule(element.cast())
}

/// Whether a read that gave no text says the element has no such name. An unnamed AppKit text
/// view fails the read of its description instead of answering that it has none, so that failure
/// counts only for a text area that answers for its caret, which is all a click there moves.
#[cfg(target_os = "macos")]
fn nameless(role: &Value, attr: &str, error: ax::AXError, caret: impl FnOnce() -> bool) -> bool {
    matches!(error, ax::kAXErrorNoValue | ax::kAXErrorAttributeUnsupported)
        || (error == ax::kAXErrorFailure
            && role == "AXTextArea"
            && attr == "AXDescription"
            && caret())
}

#[cfg(target_os = "macos")]
unsafe fn read_error(element: ax::AXUIElementRef, attr: &str) -> ax::AXError {
    let attr = CFString::new(attr);
    let mut value = std::ptr::null();
    let error = ax::AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if !value.is_null() {
        drop(CFType::wrap_under_create_rule(value));
    }
    error
}

/// Match both the menu's WindowServer id and the window that owns the focused item.
#[cfg(target_os = "macos")]
pub(super) fn focused_menu(pid: i32, window: u32, cover: u32) -> bool {
    unsafe {
        let Some(item) = exact_target::focused_element_in_window(pid, window) else {
            return false;
        };
        let _owned = take(item);
        ax::ax_get_window_id(item) == Some(cover)
            && matches!(ax::copy_string_attr(item, "AXRole").as_deref(), Some("AXMenu" | "AXMenuItem"))
    }
}

/// The element's role and names, or `None` when a read failed; a name it does not have is no failure.
#[cfg(target_os = "macos")]
unsafe fn named(element: ax::AXUIElementRef) -> Option<Value> {
    let mut row = json!({"role": ax::copy_string_attr(element, "AXRole")});
    for (key, attr) in [("title", "AXTitle"), ("description", "AXDescription")] {
        let text = ax::copy_string_attr(element, attr);
        let caret = || read_error(element, "AXSelectedTextRange") == ax::kAXErrorSuccess;
        if text.is_none() && !nameless(&row["role"], attr, read_error(element, attr), caret) {
            return None;
        }
        row[key] = json!(text);
    }
    Some(row)
}

#[cfg(target_os = "macos")]
unsafe fn window_element(app: ax::AXUIElementRef, pid: i32, window: Option<u32>) -> Option<(ax::AXUIElementRef, CFType)> {
    let windows = match window {
        Some(id) => ax::copy_ax_windows_including_or_error(app, pid, id).0,
        None => ax::copy_element_attr(app, "AXFocusedWindow").into_iter().collect(),
    };
    let owned: Vec<_> = windows.into_iter().map(|el| (el, take(el))).collect();
    owned
        .into_iter()
        .find(|(el, _)| window.is_none_or(|id| ax::ax_get_window_id(*el) == Some(id)))
}

/// The window's default button, `null` when it has none, or `None` when that could not be read.
#[cfg(target_os = "macos")]
unsafe fn default_button(app: ax::AXUIElementRef, pid: i32, window: Option<u32>) -> Option<Value> {
    let (el, _owned) = window_element(app, pid, window)?;
    let Some(button) = ax::copy_element_attr(el, "AXDefaultButton") else {
        return ax::attr_is_absent(el, "AXDefaultButton").then_some(Value::Null);
    };
    let _owned = take(button);
    named(button)
}

/// What macOS itself reports for an input: the default button Return may press and the element
/// under a point. A foreground click lands on whichever of the app's windows is on top there, such as
/// a menu, so its element counts too. `None` when the app or either of them could not be read.
#[cfg(target_os = "macos")]
fn native(args: &Value, pid: i32, window: Option<u32>, frame: Option<Frame>, returns: bool) -> Option<Value> {
    #[cfg(test)]
    if !super::delivery::live_proof() {
        let default = &args["fixture_key"]["default"];
        let front = args["delivery_mode"] == "foreground";
        let hit = Some(&args["fixture_point"]).filter(|hit| front || hit["sibling"] != true).unwrap_or(&Value::Null);
        return (*default != "unreadable" && *hit != "unreadable")
            .then(|| json!({"default": default, "hit": hit}));
    }
    unsafe {
        let app = ax::AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let _owned = take(app);
        ax::AXUIElementSetMessagingTimeout(app, 0.25);
        let ours = |element| {
            window.is_none_or(|id| {
                exact_target::element_window_id(element).is_some_and(|owner| owner.is(id))
            })
        };
        let default = if returns { default_button(app, pid, window)? } else { Value::Null };
        let found = screen_point(args, window, frame)
            .and_then(|(x, y)| ax::element_at_screen_position(pid, x, y));
        let mut hit = Value::Null;
        if let Some(found) = found {
            let _owned = take(found);
            if args["delivery_mode"] == "foreground" || ours(found) {
                hit = named(found)?;
            }
        }
        Some(json!({"default": default, "hit": hit}))
    }
}

#[cfg(target_os = "macos")]
fn screen_point(args: &Value, window: Option<u32>, frame: Option<Frame>) -> Option<(f64, f64)> {
    let (x, y) = (args["x"].as_f64()?, args["y"].as_f64()?);
    let Some(window) = window else {
        return Some((x, y));
    };
    let bounds = windows::window_bounds_by_id(window)?;
    let (scale_x, scale_y) = match frame {
        Some(frame) => (frame[4], frame[5]),
        None => {
            let png = capture::screenshot_window_bytes(window).ok()?;
            let (width, height) = capture::png_dimensions(&png).ok()?;
            (
                bounds.width / f64::from(width),
                bounds.height / f64::from(height),
            )
        }
    };
    Some((bounds.x + x * scale_x, bounds.y + y * scale_y))
}

async fn read(channel: &mut Channel, args: Value, by: Instant) -> Result<Value, &'static str> {
    timeout_at(by, channel.call("get_window_state", Some(args)))
        .await
        .map_err(|_| "desktop_timeout")?
        .map_err(|_| "driver_error")
}

/// A complete card read can prove that only the revision and snapshot handles rotated.
pub(super) fn approval_read(args: &Value, tree: &Value) -> bool {
    args["tree_format"] == "elements"
        && args["session"]
            .as_str()
            .is_some_and(|s| s.starts_with("hyperneo-approval-"))
        && args["query"].is_null()
        && args["since"].is_null()
        && tree["pid"] == args["pid"]
        && tree["window_id"] == args["window_id"]
        && tree["screenshot_frame_valid"] == true
        && complete(tree)
}

fn complete(tree: &Value) -> bool {
    tree["observations"].is_array()
        && tree["elements"].is_array()
        && tree["degraded_reason"].is_null()
        && (tree["nodes_pending"].is_null() || tree["nodes_pending"] == 0)
        && [
            "truncated",
            "depth_truncated",
            "observations_truncated",
            "degraded",
        ]
        .iter()
        .all(|key| tree[*key].is_null() || tree[*key] == false)
}

/// Match the same unique smallest control as the daemon, without redirecting the click.
fn click_target<'a>(tree: &'a Value, args: &Value) -> Option<&'a Value> {
    if let Some(token) = args["element_token"].as_str() {
        return tree["elements"].as_array()?.iter().find(|row| row["element_token"] == token);
    }
    let scale = tree["screenshot_scale"].as_f64().filter(|s| *s > 0.0)?;
    under(tree, args, (1.0 / scale, 1.0 / scale))
}

/// The unique smallest control under the point, at the given screen points per pixel.
fn under<'a>(tree: &'a Value, args: &Value, scale: (f64, f64)) -> Option<&'a Value> {
    let rows = tree["elements"].as_array()?;
    let (_, x, y) = aim::target(args)?;
    let x = x * scale.0 + tree["window_bounds"]["x"].as_f64()?;
    let y = y * scale.1 + tree["window_bounds"]["y"].as_f64()?;
    let mut hits = rows
        .iter()
        .filter_map(|row| {
            let frame = &row["frame"];
            let dx = x - frame["x"].as_f64()?;
            let dy = y - frame["y"].as_f64()?;
            let (w, h) = (frame["w"].as_f64()?, frame["h"].as_f64()?);
            (dx >= 0.0 && dx < w && dy >= 0.0 && dy < h).then_some((w * h, row))
        })
        .collect::<Vec<_>>();
    hits.sort_by(|a, b| a.0.total_cmp(&b.0));
    let (area, row) = hits.first()?;
    hits.get(1)
        .is_none_or(|next| next.0 > *area)
        .then_some(*row)
}

fn unchanged(before: &Value, current: &Value, target: &Value) -> bool {
    if !current["located"].is_u64() || current["located"] != target["walk_order"] {
        return false;
    }
    if [
        "window_title",
        "window_bounds",
        "screenshot_scale",
        "screenshot_width",
        "screenshot_height",
        "observations",
    ]
    .iter()
    .any(|key| before[*key] != current[*key])
    {
        return false;
    }
    let (Some(a), Some(b)) = (
        before["elements"].as_array(),
        current["elements"].as_array(),
    ) else {
        return false;
    };
    a.len() == b.len()
        && a.iter().zip(b).all(|(old, new)| {
            let (Some(old), Some(new)) = (old.as_object(), new.as_object()) else {
                return false;
            };
            old.len() == new.len()
                && old.iter().all(|(key, value)| {
                    if key == "element_token" {
                        value.is_string() && new.get(key).is_some_and(Value::is_string)
                    } else {
                        new.get(key) == Some(value)
                    }
                })
        })
}

const FIELDS: [&str; 3] = ["AXTextField", "AXTextArea", "AXComboBox"];
const CHOICES: [&str; 4] = [
    "AXRadioButton",
    "AXCheckBox",
    "AXPopUpButton",
    "AXMenuButton",
];

fn card_view(tree: &Value, target: &Value, compare: CardCompare) -> Option<Value> {
    let elements = tree["elements"].as_array()?;
    let mut rows: Vec<&Value> = elements
        .iter()
        .chain(tree["observations"].as_array()?)
        .collect();
    rows.sort_by_key(|row| row["walk_order"].as_i64());
    let at = rows.iter().position(|row| std::ptr::eq(*row, target))?;
    let depth = |row: &Value| row["depth"].as_i64().filter(|d| *d >= 0).unwrap_or(-1);
    let span = |level: i64| {
        let (mut start, mut end) = (at, at);
        while start > 0 && depth(rows[start - 1]) > level {
            start -= 1;
        }
        while end + 1 < rows.len() && depth(rows[end + 1]) > level {
            end += 1;
        }
        (start, end + 1)
    };
    let own_end = span(depth(target)).1;
    let mut section = Vec::new();
    let mut level = depth(target) - 1;
    while level >= 0 && section.is_empty() {
        let (start, end) = span(level);
        section = rows[start..at]
            .iter()
            .chain(&rows[own_end..end])
            .filter(|row| row["role"] == "AXStaticText")
            .map(|row| {
                row["value"]
                    .as_str()
                    .or(row["label"].as_str())
                    .unwrap_or("")
            })
            .collect();
        level -= 1;
    }
    let role_in = |row: &Value, roles: &[&str]| roles.iter().any(|role| row["role"] == *role);
    let fields: Vec<_> = elements
        .iter()
        .filter(|row| role_in(row, &FIELDS))
        .map(|row| {
            ["title", "description", "placeholder", "automation_id"]
                .iter()
                .find_map(|key| row[*key].as_str())
                .unwrap_or("")
        })
        .collect();
    let values = (compare == CardCompare::Values).then(|| {
        rows.iter()
            .filter(|row| role_in(row, &FIELDS) || role_in(row, &CHOICES))
            .map(|row| row["value"].as_str().unwrap_or(""))
            .collect::<Vec<_>>()
    });
    Some(json!({
        "window": tree["window_title"], "role": target["role"], "label": target["label"],
        "origin": target["web_origin"], "fields": fields, "section": section, "values": values,
    }))
}

/// Whether another control in this read shows the same name beside the same text.
fn has_twin(tree: &Value, target: &Value, view: &Value, compare: CardCompare) -> bool {
    tree["elements"].as_array().into_iter().flatten().any(|row| {
        row["role"] == target["role"]
            && row["label"] == target["label"]
            && row["frame"] != target["frame"]
            && card_view(tree, row, compare).as_ref() == Some(view)
    })
}

/// The same control, found again by the driver, still shows what the card showed. A page can
/// reuse a control for another row, so beside a twin the page text must not have changed either.
fn same_card(before: &Value, current: &Value, target: &Value, compare: CardCompare) -> bool {
    let rows = current["elements"].as_array();
    let Some(located) = rows.into_iter().flatten().find(|row| {
        current["located"].is_u64() && row["walk_order"] == current["located"]
    }) else {
        return false;
    };
    located["element_token"].is_string()
        && ["w", "h"]
            .iter()
            .all(|key| located["frame"][*key].as_f64().is_some_and(|size| size > 0.0))
        && card_view(before, target, compare).is_some_and(|view| {
            card_view(current, located, compare).is_some_and(|fresh| fresh == view)
                && (!has_twin(before, target, &view, compare)
                    || before["observations"] == current["observations"])
        })
}

pub(super) async fn revision(
    channel: &mut Channel,
    views: &std::collections::BTreeMap<u64, (Value, Value)>,
    shown: &Value,
    args: &mut Value,
    approval: Option<&Value>,
    compare: Option<CardCompare>,
    facts: Option<&Value>,
    by: Instant,
) -> Result<(), &'static str> {
    let compare = compare.filter(|_| args["element_token"].is_string());
    let id = args["window_id"].as_u64().ok_or("stale_revision")?;
    let (revision, previous) = views.get(&id).ok_or("stale_revision")?;
    if *revision != args["ui_tree_revision"] {
        return Err("stale_revision");
    }
    let approval = approval.filter(|tree| {
        previous["session"] == args["session"]
            && tree["window_id"] == id
            && tree["pid"] == args["pid"]
    });
    let target = approval.and_then(|tree| click_target(tree, args));
    if facts.is_some() && target.is_none() {
        return Err(PAYMENT_CHANGED);
    }
    let mut lookup = json!({"pid": args["pid"], "window_id": args["window_id"]});
    for key in ["query", "max_elements", "max_depth"] {
        if !previous[key].is_null() {
            lookup[key] = previous[key].clone();
        }
    }
    lookup["session"] = json!("hyperneo-revision-check");
    lookup["include_screenshot"] = json!(target.is_some());
    if let Some(row) = target {
        lookup["tree_format"] = json!("elements");
        if previous["verbose"] == true {
            lookup["verbose"] = json!(true);
        }
        lookup["locate"] = json!({"element_token":row["element_token"], "session":args["session"]});
    } else if shown.is_string() {
        lookup["since"] = shown.clone();
    }
    let body = read(channel, lookup, by).await?;
    let current = &body["structuredContent"];
    if body["isError"] == true || current["window_id"] != id {
        return Err("stale_revision");
    }
    let next = &current["ui_tree_revision"];
    // Any read of the window can move its revision. The worker's rows are what must be unchanged,
    // and the worker keeps the revision it was given, so only the driver gets the new one.
    if next != revision && current["since_status"] == "no_change" {
        args["ui_tree_revision"] = next.clone();
    } else if next != revision {
        let Some((before, row)) = approval.zip(target) else {
            return Err("stale_revision");
        };
        if !next
            .as_u64()
            .zip(revision.as_u64())
            .is_some_and(|(new, old)| new > old)
            || !approval_read(previous, current)
            || !match compare {
                Some(compare) => same_card(before, current, row, compare),
                None => unchanged(before, current, row),
            }
        {
            return Err("stale_revision");
        }
        args["ui_tree_revision"] = next.clone();
    }
    if let Some(facts) = facts {
        if !approval_read(previous, current)
            || read_facts(current, by).await.as_ref() != Some(facts)
        {
            return Err(PAYMENT_CHANGED);
        }
    }
    Ok(())
}

/// The payment facts of a read that located its target, as a payment card shows and sends them.
pub(super) async fn read_facts(tree: &Value, by: Instant) -> Option<Value> {
    let located = tree["elements"]
        .as_array()?
        .iter()
        .find(|row| tree["located"].is_u64() && row["walk_order"] == tree["located"])?;
    let pid = tree["pid"].as_i64().and_then(|p| i32::try_from(p).ok());
    let window = tree["window_id"]
        .as_u64()
        .and_then(|w| u32::try_from(w).ok());
    let address = match pid.zip(window) {
        Some((pid, window)) => timeout_at(
            by,
            tokio::task::spawn_blocking(move || document(pid, window)),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .flatten(),
        None => None,
    };
    Some(payment_facts(tree, located, address.as_deref()))
}

const LINE_BREAKS: [char; 5] = ['\r', '\n', '\u{85}', '\u{2028}', '\u{2029}'];

/// Judge a click, a key press that activates something or an input the worker says pays; other
/// inputs are not gated. For fresh clicks, inspect nearby controls for commitments
/// without moving the point. Bind direct hits and native menu items to the checked identity.
/// `held` keeps payments for the human; without it the worker has asked and nothing needs a card.
#[allow(clippy::too_many_arguments)]
pub(super) async fn commitment(
    channel: &mut Channel,
    tool: &str,
    args: &Value,
    effect: Option<Effect>,
    frame: Option<Frame>,
    aims: bool,
    held: bool,
    by: Instant,
) -> Result<Option<Judged>, &'static str> {
    let key = activation_key(tool, args);
    let text = args["text"].as_str().filter(|_| tool == "type_text");
    let returns = key == Some(Key::Return) || text.is_some_and(|text| text.contains(LINE_BREAKS));
    let activates = matches!(tool, "click" | "double_click" | "right_click") || key.is_some() || returns;
    if !activates && effect != Some(Effect::Payment) {
        return Ok(None);
    }
    let token = args["element_token"].is_string();
    let mut lookup = aim::read(args);
    let point = aim::target(args).filter(|_| aims && tool == "click").zip(frame);
    if point.is_none() {
        lookup["session"] = json!("hyperneo-commitment");
    }
    if token {
        lookup["locate"] = json!({"element_token": args["element_token"], "session": args["session"]});
    }
    let (mut tree, mut whole) = (None, false);
    // Two reads, plus one of the whole window when the second is the first to miss the element.
    for again in [true, false, false] {
        match read(channel, lookup.clone(), by).await {
            Err("desktop_timeout") => return Err("desktop_timeout"),
            Ok(mut body) if body["isError"] != true => {
                let shown = body["structuredContent"].take();
                whole = complete(&shown);
                tree = Some(shown);
            }
            _ => {}
        }
        if whole {
            break;
        }
        let missed = token && tree.as_ref().is_none_or(|tree| tree["located"].is_null());
        if missed && lookup["max_elements"] != WHOLE_WINDOW {
            widen(&mut lookup);
        } else if !again {
            break;
        }
    }
    let tree = tree.ok_or("target_unverified")?;
    let cut = held && !whole && lookup["max_elements"] == WHOLE_WINDOW;
    let rows = tree["elements"].as_array().map(Vec::as_slice).unwrap_or_default();
    let pointed = !token && key.is_none() && args["x"].is_number() && args["y"].is_number();
    let mut pressed = None;
    let mut nearby = Vec::new();
    let front = args["delivery_mode"] == "foreground";
    let body = json!({"structuredContent": &tree});
    let aim = point.filter(|_| whole).and_then(|((_, x, y), frame)| aim::choose(&body, frame, (x, y)));
    match &aim {
        Some(aim::Aim::Menu(token) | aim::Aim::Direct(token)) => {
            pressed = rows.iter().find(|row| row["element_token"] == token.as_str());
            if pressed.is_some_and(|row| !aim::visible(&body, row) && (front || !aim::pressable(row))) {
                return Err(HIDDEN);
            }
        }
        Some(aim::Aim::CheckOnly(tokens)) => {
            nearby = rows.iter()
                .filter(|row| row["element_token"].as_str().is_some_and(|token| tokens.iter().any(|near| near == token)))
                .collect();
        }
        Some(aim::Aim::Unverified) => return Err("target_unverified"),
        _ => {}
    }
    let found = if token {
        rows.iter().find(|row| tree["located"].is_u64() && row["walk_order"] == tree["located"])
    } else if key.is_none() && text.is_none() {
        pressed.or_else(|| match frame {
            Some(frame) => under(&tree, args, (frame[4], frame[5])),
            None => click_target(&tree, args),
        })
    } else {
        rows.iter().find(|row| row["focused"] == true)
    };
    let pid = args["pid"].as_i64().and_then(|pid| i32::try_from(pid).ok());
    let window = args["window_id"].as_u64().or(tree["window_id"].as_u64()).and_then(|id| u32::try_from(id).ok());
    let mut system = json!({});
    if let Some(pid) = pid.filter(|_| returns || (pointed && (front || pressed.is_none()))) {
        let args = args.clone();
        let asked = tokio::task::spawn_blocking(move || native(&args, pid, window, frame, returns));
        system = timeout_at(by, asked).await.ok().and_then(Result::ok).flatten().ok_or("target_unverified")?;
    }
    let none = json!({});
    let target = found.unwrap_or(&none);
    if held && (key.is_some() || returns) && found.is_none() && commits(&tree) {
        return Err("target_unverified");
    }
    let judge = |input: &Input| gate(input, effect, Some(&tree)).filter(|_| held);
    let default = Some(&system["default"]).filter(|row| row.is_object());
    let hit = Some(&system["hit"]).filter(|row| row.is_object());
    let input = match (activates, returns) {
        (false, _) => Input::Press(&none),
        (_, true) => Input::Return { field: target, default },
        _ => Input::Press(target),
    };
    let (card, target) = judge(&input).map(|card| (Some(card), target))
        .or_else(|| hit.into_iter().chain(nearby).find_map(|row| {
            judge(&Input::Press(row)).map(|card| (Some(card), row))
        }))
        .unwrap_or((None, target));
    if cut && card.is_none() && (found.is_none() || page_decides(&input)) {
        return Err(TARGET_READ_INCOMPLETE);
    }
    Ok(Some(Judged { card, label: label(target), read: whole, aim }))
}

#[cfg(target_os = "macos")]
fn document(pid: i32, window: u32) -> Option<String> {
    #[cfg(test)]
    if !super::delivery::live_proof() {
        return Some("https://example.org?form=1#details".into());
    }
    unsafe {
        let app = ax::AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let _owned = take(app);
        ax::AXUIElementSetMessagingTimeout(app, 0.25);
        ax::copy_ax_windows(app)
            .into_iter()
            .map(|el| (el, take(el)))
            .collect::<Vec<_>>()
            .iter()
            .find(|(el, _)| ax::ax_get_window_id(*el) == Some(window))
            .and_then(|(el, _)| ax::copy_string_attr(*el, "AXDocument"))
    }
}

/// Refuse a press on a named control that is scrolled out of view, unless the driver presses it by
/// name: a press by position would land on whatever covers that spot.
pub(super) async fn in_view(channel: &mut Channel, tool: &str, args: &Value, front: bool, by: Instant) -> Result<(), &'static str> {
    let presses = matches!(tool, "click" | "double_click" | "right_click") || activation_key(tool, args).is_some();
    if !presses || !args["element_token"].is_string() {
        return Ok(());
    }
    let (body, element) = located(channel, args, &args["element_token"], by).await?;
    let named = tool == "press_key"
        || (tool == "click" && !front && aim::pressable(&element));
    if named || aim::visible(&body, &element) { Ok(()) } else { Err(HIDDEN) }
}

/// The arguments a window check reads with. The driver finds a token only in the session that read
/// it, so a call that names none is checked in the session of the window's last read.
pub(super) fn sourced(args: &Value, read: &Value) -> Value {
    let mut args = args.clone();
    if !args["session"].is_string() && read["session"].is_string() {
        args["session"] = read["session"].clone();
    }
    args
}

/// A read of the window that also asks for the row of the element a token names.
fn lookup(args: &Value, token: &Value) -> Value {
    let mut lookup = aim::read(args);
    if args["session"] == aim::SESSION {
        lookup["session"] = json!("hyperneo-action-guard");
    }
    lookup["locate"] = json!({"element_token": token, "session": args["session"]});
    lookup["include_screenshot"] = json!(false);
    lookup
}

fn widen(lookup: &mut Value) {
    lookup["max_elements"] = json!(WHOLE_WINDOW);
    lookup["timeout_ms"] = json!(WHOLE_WINDOW_MS);
    lookup["max_depth"] = json!(WHOLE_WINDOW_DEPTH);
}

/// A read that asks for an element, repeated over the whole window when the first stops before it.
async fn seek(channel: &mut Channel, mut lookup: Value, by: Instant) -> Result<Value, &'static str> {
    let body = read(channel, lookup.clone(), by).await?;
    let missed = body["isError"] != true
        && located_row(&body).is_none()
        && !complete(&body["structuredContent"]);
    if !missed || lookup["max_elements"] == WHOLE_WINDOW {
        return Ok(body);
    }
    widen(&mut lookup);
    read(channel, lookup, by).await
}

fn located_row(body: &Value) -> Option<&Value> {
    let current = &body["structuredContent"];
    let order = current["located"].as_u64()?;
    current["elements"]
        .as_array()?
        .iter()
        .find(|row| row["walk_order"].as_u64() == Some(order))
}

/// A fresh read of the window, and the row in it of the element a token names.
async fn located(channel: &mut Channel, args: &Value, token: &Value, by: Instant) -> Result<(Value, Value), &'static str> {
    let body = seek(channel, lookup(args, token), by).await?;
    let element = located_row(&body).cloned().ok_or_else(|| {
        let tree = &body["structuredContent"];
        if body["isError"] != true && tree["elements"].is_array() && !complete(tree) {
            TARGET_READ_INCOMPLETE
        } else {
            "target_unverified"
        }
    })?;
    Ok((body, element))
}

/// Every element token in the arguments, however deep.
fn tokens<'a>(args: &'a Value, found: &mut Vec<&'a Value>) {
    match args {
        Value::Object(fields) => {
            for (key, value) in fields {
                if key == "element_token" {
                    found.push(value);
                } else {
                    tokens(value, found);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| tokens(item, found)),
        _ => {}
    }
}

fn secure(row: &Value) -> bool {
    ["role", "subrole"].iter().any(|key| row[*key] == "AXSecureTextField")
}

/// Whether one read answers for every token: it shows the whole window with no secure field and
/// found the first token's element, and each token is from the snapshot of the window the worker
/// was last shown and names a row the read has.
fn clear(body: &Value, args: &Value, shown: &Value, tokens: &[&Value]) -> bool {
    let tree = &body["structuredContent"];
    let rows = || tree["elements"].as_array().into_iter().flatten();
    body["isError"] != true
        && tree["pid"] == args["pid"]
        && tree["window_id"] == args["window_id"]
        && tree["located"].is_u64()
        && complete(tree)
        && !rows().any(secure)
        && tokens.iter().all(|token| {
            token.as_str().and_then(|token| token.split_once(':')).is_some_and(|(snapshot, index)| {
                *shown == snapshot && index.parse::<u64>().is_ok_and(|index| rows().any(|row| row["element_index"] == index))
            })
        })
}

/// Refuse an input when any element it names is a secure field or is not in the window. Text or a
/// key that names none goes to the focused control, which a read must show is not one.
pub(super) async fn no_secure_field(channel: &mut Channel, tool: &str, args: &Value, shown: &Value, share: bool, by: Instant) -> Result<(), &'static str> {
    let mut found = Vec::new();
    tokens(args, &mut found);
    if !found.iter().all(|token| token.is_string()) {
        return Err("target_unverified");
    }
    if matches!(tool, "type_text" | "press_key") && found.is_empty() {
        let mut lookup = aim::read(args);
        lookup["session"] = json!("hyperneo-action-guard");
        lookup["include_screenshot"] = json!(false);
        let focus = |body: &Value| {
            let rows = body["structuredContent"]["elements"].as_array();
            rows.into_iter().flatten().find(|row| row["focused"] == true).cloned()
        };
        let mut body = read(channel, lookup.clone(), by).await?;
        // On a long page the short read can stop before the focused control.
        if body["isError"] != true && focus(&body).is_none() && !complete(&body["structuredContent"]) {
            widen(&mut lookup);
            body = read(channel, lookup, by).await?;
        }
        let tree = &body["structuredContent"];
        return match &focus(&body) {
            Some(element) if secure(element) => Err("secure_field"),
            None if !complete(tree) => Err("target_unverified"),
            _ => Ok(()),
        };
    }
    // One token needs only its own look-up.
    let several = share && found.len() > 1;
    for (index, token) in found.iter().enumerate() {
        let whole = several && index == 0;
        let mut lookup = lookup(args, token);
        if whole {
            widen(&mut lookup);
        }
        let body = seek(channel, lookup, by).await?;
        if whole && clear(&body, args, shown, &found) {
            return Ok(());
        }
        if secure(located_row(&body).ok_or("target_unverified")?) {
            return Err("secure_field");
        }
    }
    Ok(())
}

#[cfg(test)]
mod peer_tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn only_a_text_area_with_a_caret_may_fail_to_read_its_description() {
        let area = json!("AXTextArea");
        let button = json!("AXButton");
        for error in [ax::kAXErrorNoValue, ax::kAXErrorAttributeUnsupported] {
            assert!(nameless(&button, "AXTitle", error, || false));
        }
        assert!(nameless(&area, "AXDescription", ax::kAXErrorFailure, || true));
        assert!(!nameless(&area, "AXDescription", ax::kAXErrorFailure, || false));
        for (role, attr, error) in [
            (&button, "AXDescription", ax::kAXErrorFailure),
            (&Value::Null, "AXDescription", ax::kAXErrorFailure),
            (&area, "AXTitle", ax::kAXErrorFailure),
            (&area, "AXDescription", ax::kAXErrorCannotComplete),
            (&area, "AXDescription", ax::kAXErrorInvalidUIElement),
            (&area, "AXDescription", ax::kAXErrorSuccess),
        ] {
            assert!(!nameless(role, attr, error, || true), "{role} {attr} {error}");
        }
    }
}
