use super::{
    aim::{self, Frame},
    channel::Channel,
    host::CardCompare,
    commitment::{addressed, arrow_browses, gate, label, opens, payment_facts, payment_method_shown, site_allowed, Card, Effect, Input, Judged, Mode, Sites},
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

const CARD: &str = "action_needs_card";
const HIDDEN: &str = "target_not_visible";
const PAYMENT_CHANGED: &str = "payment_changed";
const SITE: &str = "site_not_approved";
const FOCUS: &str = "focus_unknown";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Key {
    Return,
    Space,
}

fn pressed_key(tool: &str, args: &Value) -> Option<String> {
    let key = args["key"].as_str().filter(|_| tool == "press_key")?;
    Some(key.to_ascii_lowercase().replace([' ', '-', '_'], ""))
}

/// A key that fills nothing in, so any site may get it. `Within` moves inside the page, which
/// changes the value of a focused choice such as a dropdown; `Away` leaves the control alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Move {
    Within,
    Away,
}

fn moves(tool: &str, args: &Value) -> Option<Move> {
    let key = pressed_key(tool, args)?;
    let held = args["modifiers"].as_array().map(Vec::as_slice).unwrap_or_default();
    match held {
        [] => match key.as_str() {
            "up" | "down" | "left" | "right" | "uparrow" | "downarrow" | "leftarrow" | "rightarrow"
            | "arrowup" | "arrowdown" | "arrowleft" | "arrowright" | "pageup" | "pagedown" | "home"
            | "end" => Some(Move::Within),
            "tab" | "escape" | "esc" => Some(Move::Away),
            _ => None,
        },
        [one] if one == "shift" => (key == "tab").then_some(Move::Away),
        [one] if one == "command" || one == "cmd" => {
            matches!(key.as_str(), "t" | "n" | "l" | "r" | "[" | "]").then_some(Move::Away)
        }
        _ => None,
    }
}

fn activation_key(tool: &str, args: &Value) -> Option<Key> {
    match pressed_key(tool, args)?.as_str() {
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

/// Browsers whose address field carries no name of its own in a window read, unlike Safari's.
const BROWSERS: [&str; 2] = ["com.google.Chrome", "org.mozilla.firefox"];

/// Where a browser's address field would be: the frame of the native field that gets this Return.
/// A point is clicked first, which can move the focus, so it proves nothing about the field.
fn address_frame(bundle: &Value, args: &Value, field: &Value) -> Option<[f64; 4]> {
    let plain = args["modifiers"].is_null() || args["modifiers"].as_array().is_some_and(Vec::is_empty);
    if !BROWSERS.iter().any(|browser| bundle == browser)
        || !plain
        || !args["x"].is_null()
        || !args["y"].is_null()
        || field["in_web_content"] == true
    {
        return None;
    }
    let side = |key: &str| field["frame"][key].as_f64();
    Some([side("x")?, side("y")?, side("w")?, side("h")?])
}

/// The text fields in a window's own toolbars. A page can draw a toolbar too, so only plain groups
/// lead to one: a web area, a sheet or a popover is never entered. `None` when a group did not answer.
#[cfg(any(test, target_os = "macos"))]
fn toolbar_fields<N>(window: N, role: impl Fn(&N) -> Option<String>, children: impl Fn(&N) -> Option<Vec<N>>) -> Option<Vec<N>> {
    let mut fields = Vec::new();
    let mut open: Vec<_> = children(&window)?.into_iter().map(|node| (node, false)).collect();
    for _ in 0..400 {
        let Some((node, toolbar)) = open.pop() else { break };
        match role(&node).as_deref() {
            Some("AXTextField" | "AXComboBox") if toolbar => fields.push(node),
            Some(group @ ("AXGroup" | "AXToolbar")) => {
                let toolbar = toolbar || group == "AXToolbar";
                open.extend(children(&node)?.into_iter().map(|node| (node, toolbar)));
            }
            _ => {}
        }
    }
    Some(fields)
}

/// Whether two reads show one toolbar field. It changes its size when a button beside it comes or
/// goes, even between the two reads, so each only has to hold the middle of the other.
#[cfg(any(test, target_os = "macos"))]
fn same_place(a: [f64; 4], b: [f64; 4]) -> bool {
    let holds = |[x, y, w, h]: [f64; 4], [left, top, width, height]: [f64; 4]| {
        (x..x + w).contains(&(left + width / 2.0)) && (y..y + h).contains(&(top + height / 2.0))
    };
    holds(a, b) && holds(b, a)
}

#[cfg(target_os = "macos")]
unsafe fn address_field(app: ax::AXUIElementRef, pid: i32, window: u32, frame: [f64; 4]) -> Option<bool> {
    let window = window_element(app, pid, Some(window))?;
    let children = |(node, _): &(ax::AXUIElementRef, CFType)| match ax::copy_children_checked(*node) {
        Ok(found) => Some(found.into_iter().map(|el| (el, take(el))).collect()),
        Err(ax::kAXErrorCannotComplete) => None,
        Err(_) => Some(Vec::new()),
    };
    let fields = toolbar_fields(window, |(node, _)| ax::copy_string_attr(*node, "AXRole"), children)?;
    Some(fields.iter().any(|(node, _)| {
        ax::copy_string_attr(*node, "AXSubrole").as_deref() != Some("AXSecureTextField")
            && ax::element_screen_rect(*node).is_some_and(|rect| same_place(frame, rect))
    }))
}

/// What macOS itself reports for an input: the default button Return may press, the element under
/// a point, and whether the field with this frame is a browser's address field. `None` when the
/// app, the default button, the browser's toolbar or the element under the point could not be read.
#[cfg(target_os = "macos")]
fn native(args: &Value, pid: i32, window: Option<u32>, frame: Option<Frame>, returns: bool, field: Option<[f64; 4]>) -> Option<Value> {
    #[cfg(test)]
    if !super::delivery::live_proof() {
        let default = &args["fixture_key"]["default"];
        let hit = &args["fixture_point"];
        return (*default != "unreadable" && *hit != "unreadable")
            .then(|| json!({"default": default, "hit": hit, "address": false}));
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
        let address = match field.zip(window) {
            Some((frame, id)) => address_field(app, pid, id, frame)?,
            None => false,
        };
        let found = screen_point(args, window, frame)
            .and_then(|(x, y)| ax::element_at_screen_position(pid, x, y));
        let mut hit = Value::Null;
        if let Some(found) = found {
            let _owned = take(found);
            if ours(found) {
                hit = named(found)?;
            }
        }
        Some(json!({"default": default, "hit": hit, "address": address}))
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

/// The located control must be the only one with the target's role and label, on the same view.
fn same_card(before: &Value, current: &Value, target: &Value, compare: CardCompare) -> bool {
    let Some(rows) = current["elements"].as_array() else {
        return false;
    };
    let twins: Vec<_> = rows
        .iter()
        .filter(|row| {
            row["role"] == target["role"]
                && row["label"] == target["label"]
                && row["element_token"].is_string()
                && ["w", "h"]
                    .iter()
                    .all(|key| row["frame"][*key].as_f64().is_some_and(|size| size > 0.0))
        })
        .collect();
    let [located] = twins[..] else {
        return false;
    };
    current["located"].is_u64()
        && located["walk_order"] == current["located"]
        && card_view(before, target, compare).is_some_and(|view| {
            card_view(current, located, compare).is_some_and(|fresh| fresh == view)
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

/// Judge a click, key press or code entry; other inputs are not gated. A read that stays
/// incomplete counts as a payment page on which a payment method has appeared. `aims` says the
/// host may press the control a click is aimed at, which is then the one judged and returned, so
/// a page that changes afterwards cannot put another control under the press.
#[allow(clippy::too_many_arguments)]
pub(super) async fn commitment(
    channel: &mut Channel,
    bundle: &Value,
    tool: &str,
    args: &Value,
    effect: Option<Effect>,
    mode: Mode,
    seen: bool,
    frame: Option<Frame>,
    aims: bool,
    by: Instant,
) -> Result<Option<Judged>, &'static str> {
    let key = activation_key(tool, args);
    let text = args["text"].as_str().filter(|_| tool == "type_text");
    let returns = key == Some(Key::Return) || text.is_some_and(|text| text.contains(LINE_BREAKS));
    let code = text.is_some_and(|text| {
        let text = text.trim();
        (4..=8).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit())
    });
    if !(matches!(tool, "click" | "double_click" | "right_click") || key.is_some() || returns || code) {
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
    let mut tree = None;
    for _ in 0..2 {
        match read(channel, lookup.clone(), by).await {
            Err("desktop_timeout") => return Err("desktop_timeout"),
            Ok(body) if body["isError"] != true && complete(&body["structuredContent"]) => {
                tree = Some(body["structuredContent"].clone());
                break;
            }
            _ => {}
        }
    }
    let none = json!({});
    let Some(tree) = tree else {
        channel.payment_shown = true;
        let card = gate(&Input::Press(&none), effect, mode, true, None);
        return Ok(Some(Judged { card, label: String::new(), read: false, default: false, aim: None, opens: false }));
    };
    let rows = tree["elements"].as_array().map(Vec::as_slice).unwrap_or_default();
    let pointed = !token && key.is_none() && args["x"].is_number() && args["y"].is_number();
    let mut pressed = None;
    let body = json!({"structuredContent": &tree});
    let aim = point.and_then(|((_, x, y), frame)| aim::choose(&body, frame, (x, y)));
    match &aim {
        Some(aim::Aim::Press(token)) => {
            pressed = rows.iter().find(|row| row["element_token"] == token.as_str());
            if pressed.is_some_and(|row| !aim::visible(&body, row)) {
                return Err(HIDDEN);
            }
        }
        Some(aim::Aim::Ambiguous) => return Err("ambiguous_target"),
        Some(aim::Aim::MenuOpen) => return Err("menu_open_click_not_on_menu_item"),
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
    if let Some(pid) = pid.filter(|_| returns || (pointed && pressed.is_none())) {
        let args = args.clone();
        let field = found.filter(|_| returns).and_then(|field| address_frame(bundle, &args, field));
        let asked = tokio::task::spawn_blocking(move || native(&args, pid, window, frame, returns, field));
        system = timeout_at(by, asked).await.ok().and_then(Result::ok).flatten().ok_or("target_unverified")?;
    }
    let mut target = found.cloned().unwrap_or(json!({}));
    let value = target["value"].as_str().unwrap_or("").to_owned();
    if system["address"] == true && opens(&value) {
        target["automation_id"] = json!(super::commitment::ADDRESS);
    }
    let line = text.and_then(|text| text.strip_suffix("\r\n").or_else(|| text.strip_suffix(LINE_BREAKS)));
    let opens = args["x"].is_null()
        && args["y"].is_null()
        && addressed(&target)
        && opens(&value)
        && line.is_some_and(|line| !line.trim().is_empty() && opens(line));
    let judge = |input: &Input| gate(input, effect, mode, seen, Some(&tree));
    let default = Some(&system["default"]).filter(|row| row.is_object());
    let hit = Some(&system["hit"]).filter(|row| row.is_object());
    let input = match (code, returns) {
        (true, _) => Input::Code(&target),
        (_, true) => Input::Return { field: &target, default },
        _ => Input::Press(&target),
    };
    let unresolved = found.is_none() && ((pointed && hit.is_none()) || ((returns || key.is_some()) && !token));
    let paid = seen || payment_method_shown(&tree);
    let card = judge(&input)
        .max(hit.and_then(|row| judge(&Input::Press(row))))
        .max(unresolved.then_some(if paid { Card::Unclear } else { Card::Step }));
    let default = default.is_some_and(|row| judge(&Input::Press(row)).is_some());
    Ok(Some(Judged { card, label: label(&target), read: true, default, aim, opens }))
}

/// Whole task: refuse a click, drag, key or typed text that fills in or submits a page on a site
/// that is not listed. The target is the located token, the control under each point, or else the
/// focused element; a read that fails leaves the origin unknown. A focus only moves the caret.
pub(super) async fn site(
    channel: &mut Channel,
    tool: &str,
    args: &Value,
    sites: &Sites,
    frame: Option<Frame>,
    by: Instant,
) -> Result<(), &'static str> {
    if !matches!(tool, "click" | "double_click" | "right_click" | "drag" | "press_key" | "type_text" | "set_value") {
        return Ok(());
    }
    let moving = moves(tool, args);
    if moving == Some(Move::Away) || (tool == "click" && args["action"] == "focus") {
        return Ok(());
    }
    let press = matches!(tool, "click" | "double_click" | "right_click");
    let token = args["element_token"].is_string();
    let mut lookup = aim::read(args);
    lookup["session"] = json!("hyperneo-site");
    if token {
        lookup["locate"] = json!({"element_token": args["element_token"], "session": args["session"]});
    }
    let body = read(channel, lookup, by).await?;
    let tree = &body["structuredContent"];
    let whole = body["isError"] != true && complete(tree);
    if !whole && moving.is_none() {
        return Err(SITE);
    }
    let rows = tree["elements"].as_array().map(Vec::as_slice).unwrap_or_default();
    let at = |x: &str, y: &str| {
        let point = json!({"window_id": args["window_id"], "x": args[x], "y": args[y]});
        match frame {
            Some(frame) => under(tree, &point, (frame[4], frame[5])),
            None => click_target(tree, &point),
        }
    };
    let keyed = !token && !press && tool != "drag";
    let targets = if token {
        vec![rows.iter().find(|row| tree["located"].is_u64() && row["walk_order"] == tree["located"])]
    } else if tool == "drag" {
        vec![at("from_x", "from_y"), at("to_x", "to_y")]
    } else if args["x"].is_number() && args["y"].is_number() {
        vec![at("x", "y")]
    } else {
        vec![rows.iter().find(|row| row["focused"] == true)]
    };
    if moving.is_some() && arrow_browses(tree, targets[0], whole) {
        return Ok(());
    }
    if whole && site_allowed(tree, &targets, sites, press) {
        return Ok(());
    }
    Err(if keyed && targets == [None] { FOCUS } else { SITE })
}

pub(super) struct Grant {
    pub scope: Value,
    pub plan: Value,
    pub until: Instant,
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

impl Grant {
    async fn matches(
        &self,
        tool: &str,
        args: &Value,
        tree: &Value,
        row: &Value,
        by: Instant,
    ) -> bool {
        let step = &self.plan["steps"][0];
        if step["tool"] != tool
            || step["page"] != tree["window_title"]
            || tree["pid"] != args["pid"]
            || tree["window_id"] != args["window_id"]
            || row["label"] != step["label"]
            || ["title", "description"]
                .iter()
                .any(|k| row[*k].is_string() && row[*k] != row["label"])
            || !args["x"].is_null()
            || !args["y"].is_null()
            || !args["action"].is_null()
            || !(args["button"].is_null() || args["button"] == "left")
            || !(tool == "click"
                || (tool == "press_key" && args["key"] == "Return" && args["modifiers"].is_null()))
        {
            return false;
        }
        let (Some(pid), Some(window), Some(site)) = (
            args["pid"].as_i64().and_then(|p| i32::try_from(p).ok()),
            args["window_id"]
                .as_u64()
                .and_then(|w| u32::try_from(w).ok()),
            self.plan["site"].as_str(),
        ) else {
            return false;
        };
        let read = tokio::task::spawn_blocking(move || document(pid, window));
        let Ok(Ok(Some(document))) = timeout_at(by, read).await else {
            return false;
        };
        url::Url::parse(&document)
            .is_ok_and(|url| url.scheme() == "https" && url.origin().ascii_serialization() == site)
            && Instant::now() < self.until
    }
}

pub(super) async fn preflight(
    channel: &mut Channel,
    tool: &str,
    args: &Value,
    by: Instant,
    grant: Option<&Grant>,
    opens: bool,
) -> Result<bool, &'static str> {
    let key = activation_key(tool, args);
    let pointer = matches!(tool, "click" | "double_click" | "right_click");
    if tool == "type_text"
        && !opens
        && args["text"]
            .as_str()
            .is_some_and(|text| text.contains(LINE_BREAKS))
    {
        return Err(CARD);
    }

    let token = args["element_token"].is_string();
    let mut granted = false;
    if token && (pointer || key.is_some()) {
        let mut lookup = aim::read(args);
        if args["session"] == aim::SESSION {
            lookup["session"] = json!("hyperneo-action-guard");
        }
        lookup["locate"] =
            json!({"element_token": args["element_token"], "session": args["session"]});
        lookup["include_screenshot"] = json!(false);
        let body = read(channel, lookup, by).await?;
        let current = &body["structuredContent"];
        let order = current["located"].as_u64().ok_or("target_unverified")?;
        let element = current["elements"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["walk_order"].as_u64() == Some(order))
            .ok_or("target_unverified")?;
        if !aim::visible(&body, element) {
            return Err(HIDDEN);
        }
        if let Some(grant) = grant {
            granted = grant.matches(tool, args, current, element, by).await;
        }
    }

    Ok(granted)
}

#[cfg(test)]
mod peer_tests {
    use super::*;

    #[test]
    fn only_a_field_in_the_windows_own_toolbar_is_the_address_field() {
        let read = |window: Value| {
            let role = |node: &Value| node[0].as_str().map(str::to_owned);
            let children = |node: &Value| (node[1] != "busy").then(|| node[1].as_array().cloned().unwrap_or_default());
            toolbar_fields(window, role, children).map(|fields| fields.len())
        };
        let found = |window: Value| read(window).unwrap();
        let toolbar = |field: &str| json!(["AXToolbar", [["AXButton"], ["AXGroup", [[field]]]]]);
        assert_eq!(found(json!(["AXWindow", [["AXGroup", [["AXGroup", [toolbar("AXTextField")]]]]]])), 1);
        assert_eq!(found(json!(["AXWindow", [["AXGroup", [["AXToolbar", [["AXTabGroup"]]], toolbar("AXComboBox")]]]])), 1);
        for around in ["AXWebArea", "AXScrollArea", "AXSheet", "AXPopover", "AXWindow"] {
            assert_eq!(found(json!(["AXWindow", [["AXGroup", [[around, [toolbar("AXTextField")]]]]]])), 0, "{around}");
        }
        assert_eq!(found(json!(["AXWindow", [["AXGroup", [["AXTextField"]]]]])), 0);
        assert_eq!(found(json!(["AXWindow", [["AXToolbar", [["AXWebArea", [["AXTextField"]]]]]]])), 0);
        assert_eq!(read(json!(["AXWindow", "busy"])), None);
        assert_eq!(read(json!(["AXWindow", [["AXGroup", [["AXToolbar", "busy"]]]]])), None);
    }

    #[test]
    fn an_address_field_that_changes_its_width_is_still_the_same_field() {
        let row = [180., 104., 560., 24.];
        for live in [row, [193., 104., 490., 24.], [180., 104., 693., 24.], [176., 100., 568., 32.]] {
            assert!(same_place(row, live), "{live:?}");
        }
        for live in [[187., 220., 154., 22.], [180., 128., 560., 24.], [180., 104., 560., 400.], [760., 104., 200., 24.]] {
            assert!(!same_place(row, live), "{live:?}");
        }
    }

    #[test]
    fn only_keys_that_move_around_go_to_any_site() {
        let moved = |key: &str, held: Value| moves("press_key", &json!({"key": key, "modifiers": held}));
        for (keys, kind) in [(["down", "ArrowUp", "Page Down", "home"], Move::Within), (["escape", "esc", "tab", "Tab"], Move::Away)] {
            for key in keys {
                assert_eq!((moved(key, Value::Null), moved(key, json!([]))), (Some(kind), Some(kind)), "{key}");
            }
        }
        assert_eq!(moved("tab", json!(["shift"])), Some(Move::Away));
        assert_eq!(moved("t", json!(["command"])), Some(Move::Away));
        assert_eq!(moved("n", json!(["cmd"])), Some(Move::Away));
        for key in ["return", "enter", "space", "a", "t", "delete"] {
            assert_eq!(moved(key, Value::Null), None, "{key}");
        }
        for (key, held) in [("v", json!(["command"])), ("return", json!(["command"])), ("down", json!(["option"])), ("t", json!(["command", "shift"]))] {
            assert_eq!(moved(key, held), None, "{key}");
        }
        assert_eq!(moves("type_text", &json!({"text": "down", "key": "down"})), None);
    }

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

    #[test]
    fn a_plain_return_in_a_browsers_own_field_asks_for_the_address_field() {
        let field = json!({"role": "AXTextField", "frame": {"x": 158, "y": 51, "w": 972, "h": 24}});
        let asks = |app: &str, args: Value, field: &Value| address_frame(&json!(app), &args, field);
        for app in ["com.google.Chrome", "org.mozilla.firefox"] {
            for args in [
                json!({"key": "Return"}),
                json!({"key": "Return", "element_token": "s00000001:4", "modifiers": []}),
                json!({"text": "example.com\n", "element_token": "s00000001:4"}),
            ] {
                assert_eq!(asks(app, args, &field), Some([158., 51., 972., 24.]));
            }
        }
        let chrome = "com.google.Chrome";
        assert_eq!(asks("other.app", json!({"key": "Return"}), &field), None);
        assert_eq!(asks(chrome, json!({"key": "Return", "modifiers": ["cmd"]}), &field), None);
        assert_eq!(asks(chrome, json!({"key": "Return", "x": 400, "y": 300}), &field), None);
        assert_eq!(asks(chrome, json!({"key": "Return"}), &json!({})), None);
        let mut page = field.clone();
        page["in_web_content"] = json!(true);
        assert_eq!(asks(chrome, json!({"key": "Return"}), &page), None);
    }
}
