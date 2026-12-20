use super::{
    aim::{self, Frame},
    channel::Channel,
    commitment::{gate, label, payment_facts, Effect, Input, Judged, Mode},
};
use core_foundation::base::{CFType, TCFType};
use platform_macos::{
    ax::{bindings as ax, exact_target},
    capture, windows,
};
use serde_json::{json, Value};
use tokio::time::{timeout_at, Instant};

const CARD: &str = "action_needs_card";
const HIDDEN: &str = "target_not_visible";
const PAYMENT_CHANGED: &str = "payment_changed";
const VERBS: &str =
    "pay buy purchase transfer final order send book delete remove confirm submit accept";
const CHINESE_VERBS: &str = "支付 付款 购买 購買 下单 下單 发送 發送 傳送 预订 預訂 删除 刪除 移除 确认 確認 提交 送出 同意 接受 取消订单 取消訂單";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Key {
    Return,
    Space,
}

fn activation_key(tool: &str, args: &Value) -> Option<Key> {
    let key = (tool == "press_key")
        .then(|| args["key"].as_str())
        .flatten()?;
    match key
        .to_ascii_lowercase()
        .replace([' ', '-', '_'], "")
        .as_str()
    {
        "return" | "enter" | "kpenter" | "numpadenter" => Some(Key::Return),
        "space" => Some(Key::Space),
        _ => None,
    }
}

fn sensitive_label(label: &str) -> bool {
    let label = label.trim();
    if label.to_ascii_lowercase().starts_with("place order") {
        return true;
    }
    let first = label
        .split(|c: char| !c.is_alphabetic())
        .find(|word| !word.is_empty());
    VERBS
        .split_whitespace()
        .any(|verb| first.is_some_and(|word| word.eq_ignore_ascii_case(verb)))
        || CHINESE_VERBS
            .split_whitespace()
            .any(|verb| label.starts_with(verb))
}

fn labelled(element: &Value) -> bool {
    ["title", "description", "label"]
        .iter()
        .find_map(|name| element[*name].as_str())
        .is_some_and(sensitive_label)
}

fn text_entry(role: Option<&str>, subrole: Option<&str>, browser_address: bool) -> bool {
    matches!(role, Some("AXTextField" | "AXTextArea" | "AXComboBox"))
        && subrole != Some("AXSearchField")
        && !browser_address
}

const ADDRESS: &str = "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD";

fn protected_element(element: &Value, key: Option<Key>) -> bool {
    labelled(element)
        || (key == Some(Key::Return)
            && text_entry(
                element["role"].as_str(),
                element["subrole"].as_str(),
                element["identifier"] == ADDRESS && element["in_web_content"] != true,
            ))
}

unsafe fn take(element: ax::AXUIElementRef) -> CFType {
    CFType::wrap_under_create_rule(element.cast())
}

unsafe fn labels(element: ax::AXUIElementRef) -> bool {
    ["AXTitle", "AXDescription"].iter().any(|attr| {
        ax::copy_string_attr(element, attr).is_some_and(|label| sensitive_label(&label))
    })
}

unsafe fn default_button<T>(
    app: ax::AXUIElementRef,
    window: Option<u32>,
    see: impl Fn(ax::AXUIElementRef) -> T,
) -> Option<T> {
    let windows = match window {
        Some(_) => ax::copy_ax_windows(app),
        None => ax::copy_element_attr(app, "AXFocusedWindow")
            .into_iter()
            .collect(),
    };
    let owned: Vec<_> = windows.into_iter().map(|el| (el, take(el))).collect();
    owned.iter().find_map(|&(el, _)| {
        if !window.is_none_or(|id| ax::ax_get_window_id(el) == Some(id)) {
            return None;
        }
        let button = ax::copy_element_attr(el, "AXDefaultButton")?;
        let _owned = take(button);
        Some(see(button))
    })
}

unsafe fn default_button_needs_card(app: ax::AXUIElementRef, window: Option<u32>) -> bool {
    default_button(app, window, |button| labels(button)).unwrap_or(false)
}

/// The window's default button as a read row, which Return may press.
fn default_row(args: &Value, pid: i32, window: Option<u32>) -> Option<Value> {
    #[cfg(test)]
    if !super::delivery::live_proof() {
        return Some(args["fixture_key"]["default"].clone()).filter(|row| !row.is_null());
    }
    let _ = args;
    unsafe {
        let app = ax::AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let _owned = take(app);
        ax::AXUIElementSetMessagingTimeout(app, 0.25);
        default_button(app, window, |button| {
            json!({"role": "AXButton", "title": ax::copy_string_attr(button, "AXTitle"),
                "description": ax::copy_string_attr(button, "AXDescription")})
        })
    }
}

fn chrome_return(bundle: &Value, args: &Value, key: Option<Key>) -> bool {
    key == Some(Key::Return)
        && bundle == "com.google.Chrome"
        && args["window_id"]
            .as_u64()
            .is_some_and(|id| id > 0 && id <= u32::MAX as u64)
        && args["element_token"].is_null()
        && (args["modifiers"].is_null() || args["modifiers"].as_array().is_some_and(Vec::is_empty))
}

fn chrome_address(
    parents: impl Iterator<Item = impl AsRef<str>>,
    value: impl FnOnce() -> Option<String>,
) -> bool {
    // Web content can also expose a toolbar. Prove the entire path to the
    // window before reading the field, without relying on a localized label.
    let mut toolbar = false;
    for role in parents.take(16) {
        match role.as_ref() {
            "AXGroup" => {}
            "AXToolbar" => toolbar = true,
            "AXWindow" if toolbar => {
                return value().is_some_and(|text| {
                    text.split_once("://").is_some_and(|(scheme, rest)| {
                        matches!(scheme, "https" | "http")
                            && !rest.is_empty()
                            && !rest.starts_with(['/', '?', '#'])
                            && !rest.contains(char::is_whitespace)
                    })
                });
            }
            _ => return false,
        }
    }
    false
}

unsafe fn omnibox(mut node: ax::AXUIElementRef) -> bool {
    let focus = node;
    let mut owned = Vec::new();
    let parents = std::iter::from_fn(|| {
        node = ax::copy_element_attr(node, "AXParent")?;
        owned.push(take(node));
        ax::copy_string_attr(node, "AXRole")
    });
    chrome_address(parents, || ax::copy_string_attr(focus, "AXValue"))
}

fn key_needs_card(args: &Value, pid: i32, window: Option<u32>, key: Key, navigation: bool) -> bool {
    let untargeted = args["element_token"].is_null();
    #[cfg(test)]
    if !super::delivery::live_proof() {
        return (untargeted && protected_element(&args["fixture_key"]["focus"], Some(key)))
            || (key == Key::Return && labelled(&args["fixture_key"]["default"]));
    }
    unsafe {
        let app = ax::AXUIElementCreateApplication(pid);
        if app.is_null() {
            return false;
        }
        let _owned = take(app);
        ax::AXUIElementSetMessagingTimeout(app, 0.25);
        if let Some(focus) = untargeted
            .then(|| ax::copy_element_attr(app, "AXFocusedUIElement"))
            .flatten()
        {
            let _owned = take(focus);
            let in_scope = window.is_none_or(|id| {
                exact_target::element_window_id(focus).is_some_and(|owner| owner.is(id))
            });
            if in_scope && labels(focus) {
                return true;
            }
            if in_scope && key == Key::Return {
                let role = ax::copy_string_attr(focus, "AXRole");
                let subrole = ax::copy_string_attr(focus, "AXSubrole");
                let address = ax::copy_string_attr(focus, "AXIdentifier").as_deref()
                    == Some(ADDRESS)
                    || (navigation
                        && role.as_deref() == Some("AXTextField")
                        && subrole.as_deref() != Some("AXSecureTextField")
                        && omnibox(focus));
                if text_entry(role.as_deref(), subrole.as_deref(), address) {
                    return true;
                }
            }
        }
        key == Key::Return && default_button_needs_card(app, window)
    }
}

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

fn point_needs_card(args: &Value, pid: i32, window: Option<u32>, frame: Option<Frame>) -> bool {
    #[cfg(test)]
    if !super::delivery::live_proof() {
        return labelled(&args["fixture_point"]);
    }
    let Some((x, y)) = screen_point(args, window, frame) else {
        return false;
    };
    unsafe {
        let Some(hit) = ax::element_at_screen_position(pid, x, y) else {
            return false;
        };
        let _owned = take(hit);
        if window.is_some_and(|id| {
            !exact_target::element_window_id(hit).is_some_and(|owner| owner.is(id))
        }) {
            return false;
        }
        labels(hit)
    }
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
    let rows = tree["elements"].as_array()?;
    if let Some(token) = args["element_token"].as_str() {
        return rows.iter().find(|row| row["element_token"] == token);
    }
    let (_, x, y) = aim::target(args)?;
    let scale = tree["screenshot_scale"].as_f64().filter(|s| *s > 0.0)?;
    let x = x / scale + tree["window_bounds"]["x"].as_f64()?;
    let y = y / scale + tree["window_bounds"]["y"].as_f64()?;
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

/// Which part of the page a step, delete or account card approved, as the daemon compares it.
#[derive(serde::Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) enum CardCompare {
    View,
    Values,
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
    worker: &mut super::Worker,
    args: &mut Value,
    approval: Option<&Value>,
    compare: Option<CardCompare>,
    facts: Option<&Value>,
    by: Instant,
) -> Result<(), &'static str> {
    let compare = compare.filter(|_| args["element_token"].is_string());
    let id = args["window_id"].as_u64().ok_or("stale_revision")?;
    let (revision, previous) = worker.views.get_mut(&id).ok_or("stale_revision")?;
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
    }
    let body = read(&mut worker.channel, lookup, by).await?;
    let current = &body["structuredContent"];
    if body["isError"] == true || current["window_id"] != id {
        return Err("stale_revision");
    }
    let next = &current["ui_tree_revision"];
    if next != revision {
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
        *revision = next.clone();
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
/// incomplete counts as a payment page on which a payment method has appeared.
pub(super) async fn commitment(
    channel: &mut Channel,
    tool: &str,
    args: &Value,
    effect: Option<Effect>,
    seen: bool,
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
    lookup["session"] = json!("hyperneo-commitment");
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
        let card = gate(&Input::Press(&none), effect, Mode::Step, true, None);
        return Ok(Some(Judged { card, label: String::new(), read: false }));
    };
    let rows = tree["elements"].as_array().map(Vec::as_slice).unwrap_or_default();
    let target = if token {
        rows.iter().find(|row| tree["located"].is_u64() && row["walk_order"] == tree["located"])
    } else if key.is_none() && text.is_none() {
        click_target(&tree, args)
    } else {
        rows.iter().find(|row| row["focused"] == true)
    }
    .unwrap_or(&none);
    let pid = args["pid"].as_i64().and_then(|pid| i32::try_from(pid).ok());
    let window = args["window_id"].as_u64().and_then(|id| u32::try_from(id).ok());
    let default = match pid.filter(|_| returns) {
        Some(pid) => {
            let args = args.clone();
            let found = tokio::task::spawn_blocking(move || default_row(&args, pid, window));
            timeout_at(by, found).await.ok().and_then(Result::ok).flatten()
        }
        None => None,
    };
    let button = ["AXButton", "AXLink"].iter().any(|role| target["role"] == *role);
    let input = match (code, returns && !button) {
        (true, _) => Input::Code(target),
        (_, true) => Input::Return { field: target, default: default.as_ref() },
        _ => Input::Press(target),
    };
    let card = gate(&input, effect, Mode::Step, seen, Some(&tree));
    Ok(Some(Judged { card, label: label(target), read: true }))
}

pub(super) struct Grant {
    pub scope: Value,
    pub plan: Value,
    pub until: Instant,
}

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

#[allow(clippy::too_many_arguments)]
pub(super) async fn preflight(
    channel: &mut Channel,
    bundle: &Value,
    tool: &str,
    args: &mut Value,
    frame: Option<Frame>,
    by: Instant,
    may_aim: bool,
    grant: Option<&Grant>,
) -> Result<(bool, bool), &'static str> {
    let key = activation_key(tool, args);
    let pointer = matches!(tool, "click" | "double_click" | "right_click");
    if tool == "type_text"
        && args["text"]
            .as_str()
            .is_some_and(|text| text.contains(LINE_BREAKS))
    {
        return Err(CARD);
    }

    let mut window = args["window_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok());
    let token = args["element_token"].is_string();
    let mut raises = false;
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
        if !granted && protected_element(element, key) {
            return Err(CARD);
        }
        window = window.or_else(|| {
            current["window_id"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
        });
    } else if let (true, Some(frame), Some((_, x, y))) =
        (may_aim && tool == "click", frame, aim::target(args))
    {
        let body = read(channel, aim::read(args), by).await?;
        if let Some(aim) = aim::choose(&body, frame, (x, y)) {
            if let aim::Aim::Press(ref token) = aim {
                let row = body["structuredContent"]["elements"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|row| row["element_token"] == token.as_str());
                if row.is_some_and(|row| !aim::visible(&body, row)) {
                    return Err(HIDDEN);
                }
                if row.is_some_and(labelled) {
                    return Err(CARD);
                }
            }
            if aim == aim::Aim::Ambiguous {
                return Err("ambiguous_target");
            }
            raises = aim == aim::Aim::Raises;
            if !raises {
                *args = aim::aimed(args, aim);
                return Ok((false, false));
            }
        }
    }

    let pid = args["pid"].as_i64().and_then(|pid| i32::try_from(pid).ok());
    if let Some(pid) = pid.filter(|_| key.is_some() || (pointer && !token)) {
        let navigation = chrome_return(bundle, args, key);
        let args = args.clone();
        let checked = tokio::task::spawn_blocking(move || match key {
            Some(key) => key_needs_card(&args, pid, window, key, navigation),
            None => point_needs_card(&args, pid, window, frame),
        });
        if timeout_at(by, checked)
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or("target_unverified")?
        {
            return Err(CARD);
        }
    }
    Ok((raises, granted))
}

#[cfg(test)]
mod peer_tests {
    use super::*;

    #[test]
    fn chrome_return_requires_a_native_toolbar_and_a_web_address() {
        let native = ["AXGroup", "AXToolbar", "AXGroup", "AXWindow"];
        let url = "https://example.com/path?q=test";
        let accepts = |parents: &[&str], value: &str| {
            chrome_address(parents.iter().copied(), || Some(value.to_owned()))
        };
        assert!(accepts(&native, url));
        assert!(accepts(&native, "http://example.com"));
        for value in [
            "",
            "send a message",
            "javascript:void(0)",
            "file:///tmp",
            "https://",
        ] {
            assert!(!accepts(&native, value));
        }
        for parents in [
            &["AXToolbar", "AXWebArea", "AXWindow"][..],
            &["AXToolbar", "AXSheet", "AXWindow"],
            &["AXToolbar", "AXPopover", "AXWindow"],
            &["AXGroup", "AXWindow"],
            &["AXToolbar"],
        ] {
            assert!(!chrome_address(parents.iter().copied(), || panic!(
                "read outside toolbar"
            )));
        }
    }

    #[test]
    fn only_plain_return_on_the_focused_chrome_field_is_navigation() {
        let accepts = |bundle: &Value, args: &Value| {
            chrome_return(bundle, args, activation_key("press_key", args))
        };
        let chrome = json!("com.google.Chrome");
        let args = json!({"key":"Return","window_id":42});
        assert!(accepts(&chrome, &args));
        assert!(!accepts(&json!("other.app"), &args));
        for args in [
            json!({"key":"Return"}),
            json!({"key":"Space","window_id":42}),
            json!({"key":"Return","window_id":42,"modifiers":["cmd"]}),
            json!({"key":"Return","window_id":42,"element_token":"s00000001:4"}),
        ] {
            assert!(!accepts(&chrome, &args));
        }
    }
}
