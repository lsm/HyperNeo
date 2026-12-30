use serde_json::{json, Value};

/// Seconds without keyboard or mouse input before HyperNeo may bring a window forward.
const AWAY: f64 = 5.0;
const MISSED: &str = "Check the window for the expected change before repeating the action.";
const KEPT: &str = "This cannot be done in the background, and HyperNeo did not bring the \
                    window forward: act by element_token, or try again later.";
pub(super) const MENU_KEY: &str = "Nothing was pressed. This window has a menu open but could not come \
                                   to the front, so the key would close the menu. Someone may be \
                                   using this Mac. Wait, read the window, then try again.";
const TOOLS: [&str; 7] = [
    "click",
    "double_click",
    "right_click",
    "drag",
    "type_text",
    "press_key",
    "scroll",
];

/// Whether HyperNeo chooses this tool's delivery mode.
pub(super) fn chosen(tool: &str) -> bool {
    TOOLS.contains(&tool)
}

/// Seconds since the last physical keyboard, mouse or trackpad input on this Mac.
pub(super) fn seconds_since_input() -> f64 {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, kind: u32) -> f64;
    }
    // kCGEventSourceStateHIDSystemState, kCGAnyInputEventType
    unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) }
}

/// Whether nobody has touched the keyboard or mouse for a while.
#[cfg(not(test))]
pub(super) fn person_away(_: &Value) -> bool {
    seconds_since_input() >= AWAY
}

#[cfg(test)]
pub(super) fn live_proof() -> bool {
    std::env::var_os("FIXTURE_REAL_DESKTOP").is_some()
}

#[cfg(test)]
pub(super) fn person_away(arguments: &Value) -> bool {
    if live_proof() {
        return seconds_since_input() >= AWAY;
    }
    arguments["fixture_away"] == true
        || arguments["fixture_away"]
            .as_str()
            .is_some_and(|away| std::path::Path::new(away).exists())
}

fn escalates(structured: &Value) -> bool {
    let escalation = &structured["escalation"];
    escalation["target"] == "foreground" || escalation["recommended"] == "foreground"
}

pub(super) fn wants_foreground(body: &Value, pixel_click: bool) -> bool {
    let structured = &body["structuredContent"];
    let code = structured.get("code").unwrap_or(&structured["error"]["code"]);
    structured["effect"] == "refused"
        && (escalates(structured)
            || (pixel_click
                && *code == "background_unavailable"
                && structured["escalation"].is_null()))
}

pub(super) fn focus_matches(tool: &str, args: &Value) -> bool {
    if !matches!(tool, "press_key" | "type_text") {
        return true;
    }
    let Some(pid) = args["pid"].as_i64() else {
        return false;
    };
    focused_window(pid as i32).is_some_and(|focus| focus["window_id"] == args["window_id"])
}

pub(super) async fn raise_receipt(body: &mut Value, target: &Value, deadline: tokio::time::Instant) {
    let result = &body["structuredContent"];
    let observed = &result["observed"];
    let cover = &observed["occluding_window"];
    let menu = result["code"] == "bring_to_front_exact_window_unverified"
        && cover["pid"] == target["instance"]["pid"]
        && cover["window_id"] != target["window_id"]
        && cover["window_id"] == observed["process_front_window_on_display"]
        && menu_matches(target, &cover["window_id"], deadline).await;
    record_raise(body, target, menu);
}

async fn menu_matches(target: &Value, cover: &Value, deadline: tokio::time::Instant) -> bool {
    let (Some(pid), Some(window), Some(id)) = (
        target["instance"]["pid"].as_i64().and_then(|n| i32::try_from(n).ok()),
        target["window_id"].as_u64().and_then(|n| u32::try_from(n).ok()),
        cover.as_u64().and_then(|n| u32::try_from(n).ok()),
    ) else {
        return false;
    };
    let by = deadline.min(tokio::time::Instant::now() + std::time::Duration::from_millis(300));
    let check = tokio::task::spawn_blocking(move || super::action_guard::focused_menu(pid, window, id));
    matches!(tokio::time::timeout_at(by, check).await, Ok(Ok(true)))
}

fn record_raise(body: &mut Value, target: &Value, menu: bool) {
    let result = &body["structuredContent"];
    let pid = &target["instance"]["pid"];
    let window = &target["window_id"];
    let observed = &result["observed"];
    let focused = &observed["focused_window_id"];
    let frontmost = (observed["frontmost_pid"] == *pid
        && focused.as_u64().is_some_and(|id| id > 0))
    .then(|| json!({"pid": pid, "window_id": focused}));
    let effect = &result["exact_window_effect"];
    let raised = body["isError"] != true && result["activated"] == true && effect["verified"] == true;
    // A menu the window reopens lies over it, which the driver counts as another window in front.
    let under_menu = menu
        && result["process_activated"] == true
        && effect["focused"] == true
        && effect["target_visible_ordinary"] == true;
    let verified = (raised || under_menu)
        && result["pid"] == *pid
        && result["window_id"] == *window
        && frontmost.is_some()
        && focused == window;
    let code = match result["code"].as_str() {
        _ if verified => "bring_to_front_exact_window_verified",
        Some("screen_locked") => "screen_locked",
        Some(code)
            if code.starts_with("bring_to_front_")
                && code != "bring_to_front_exact_window_verified"
                && result["activated"] == false =>
        {
            code
        }
        _ if result["activated"].is_boolean() => "bring_to_front_exact_window_unverified",
        _ => "bring_to_front_unavailable",
    };
    *body = json!({"isError": !verified, "structuredContent": {
        "code": code, "activated": verified, "frontmost": frontmost,
        "unobstructed": result["exact_window_effect"]["unobstructed"],
    }, "content": [{"type": "text", "text": code}]});
}

fn focused_window(pid: i32) -> Option<Value> {
    use platform_macos::{apps::frontmost_pid, ax::bindings::focused_window_id_of_pid};
    #[cfg(test)]
    if !live_proof() {
        return None;
    }
    if frontmost_pid() != Some(pid) {
        return None;
    }
    let window = focused_window_id_of_pid(pid)?.own;
    (frontmost_pid() == Some(pid)).then(|| json!({"pid": pid, "window_id": window}))
}

async fn front_window(pid: i32, deadline: tokio::time::Instant) -> Option<Value> {
    let by = deadline.min(tokio::time::Instant::now() + std::time::Duration::from_millis(300));
    tokio::time::timeout_at(
        by,
        tokio::task::spawn_blocking(move || focused_window(pid)),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten()
}

/// Whether the key's own window already takes keys, so sending one moves no focus.
async fn in_front(args: &Value, deadline: tokio::time::Instant) -> bool {
    let Some(pid) = args["pid"].as_i64().and_then(|pid| i32::try_from(pid).ok()) else {
        return false;
    };
    #[cfg(test)]
    if let Some(path) = args["fixture_focus_read"].as_str() {
        std::fs::write(path, "").unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    front_window(pid, deadline).await.is_some_and(|front| front["window_id"] == args["window_id"])
}

/// Whether the key chooses from an open menu.
fn drives_menu(args: &Value) -> bool {
    super::action_guard::activation_key("press_key", args).is_some()
        || args["key"].as_str().is_some_and(|key| {
            key.eq_ignore_ascii_case("up") || key.eq_ignore_ascii_case("down")
        })
}

/// A background key moves focus away again, closing the window's open menu.
/// Return whether activation changed the window and requires fresh input checks.
pub(super) async fn prepare_key(
    channel: &mut super::channel::Channel,
    args: &Value,
    observed: &Value,
    deadline: tokio::time::Instant,
    ready: impl Fn() -> Result<(), &'static str>,
) -> Result<bool, &'static str> {
    use tokio::time::{timeout_at, Instant};
    if in_front(args, deadline).await {
        return ready().map(|_| false);
    }
    let by = deadline.min(Instant::now() + super::RAISE_WAIT);
    ready()?;
    if person_away(args) {
        let target = json!({"pid": args["pid"], "window_id": args["window_id"]});
        let mut reply = timeout_at(by, channel.call("bring_to_front", Some(target)))
            .await
            .map_err(|_| "desktop_timeout")?
            .map_err(|_| "driver_error")?;
        ready()?;
        raise_receipt(&mut reply, observed, by).await;
        ready()?;
        return if reply["isError"] == false {
            Ok(true)
        } else {
            Err("bring_to_front_exact_window_unverified")
        };
    }
    if drives_menu(args) {
        if Instant::now() >= by {
            return Err("desktop_timeout");
        }
        let listing = timeout_at(by, channel.call("list_windows", Some(json!({}))))
            .await
            .map_err(|_| "desktop_timeout")?
            .map_err(|_| "driver_error")?;
        ready()?;
        if listing["isError"] == true || !listing["structuredContent"]["windows"].is_array() {
            return Err("driver_error");
        }
        if super::aim::menu_open(&listing, args["window_id"].as_u64().unwrap_or_default()) {
            return Err("menu_key_requires_front");
        }
    }
    ready().map(|_| false)
}

pub(super) async fn may_raise(bundle: &str, tool: &str, args: &Value, deadline: tokio::time::Instant) -> bool {
    if !matches!(tool, "click" | "double_click" | "right_click")
        || !args["element_token"].is_null()
        || !(bundle.eq_ignore_ascii_case("com.apple.Safari")
            || bundle.eq_ignore_ascii_case("com.apple.SafariTechnologyPreview"))
    {
        return false;
    }
    let Some(pid) = args["pid"].as_i64().and_then(|p| i32::try_from(p).ok()) else {
        return true;
    };
    front_window(pid, deadline).await.is_none_or(|front| front["window_id"] != args["window_id"])
}

pub(super) async fn input_receipt(
    body: &mut Value,
    target: &Value,
    foreground: bool,
    deadline: tokio::time::Instant,
) {
    let Some(pid) = target["instance"]["pid"].as_i64() else {
        return;
    };
    let frontmost = front_window(pid as i32, deadline).await;
    let result = &mut body["structuredContent"];
    if !result.is_object() {
        *result = json!({});
    }
    result["frontmost"] = json!(frontmost);
    if !result["delivery"]["mode"].is_string() {
        result["delivery"] = json!({"mode": "unknown"});
    }
    if foreground && result["delivery"]["mode"] != "foreground" {
        result["delivery"]["warning"] =
            json!("Foreground requested but not confirmed. Check the effect before retrying.");
    }
}

/// Driver advice that cannot be followed unconditionally.
const HIDDEN: [&str; 30] = [
    "run_steps",
    "run_script",
    "get_guide",
    "set_config",
    "get_config",
    "verify_state",
    "bring_to_front",
    "hotkey",
    "move_cursor",
    "get_browser_state",
    "get_desktop_state",
    "get_accessibility_tree",
    "list_apps",
    "type_text_chars",
    "invoke_menu",
    "kill_app",
    "get_screen_size",
    "get_cursor_position",
    "check_permissions",
    "start_recording",
    "stop_recording",
    "get_recording_state",
    "replay_trajectory",
    "history_query",
    "history_status",
    "health_report",
    "install_ffmpeg",
    "agent_display",
    "mouse_drag",
    "parallel_mouse_drag",
];

fn names_hidden_tool(text: &str) -> bool {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|word| word.starts_with("browser_") || HIDDEN.contains(&word))
}

fn without_foreground(text: &str) -> String {
    let mentions_foreground = |text: &str| {
        text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|word| word.eq_ignore_ascii_case("foreground"))
    };
    if !mentions_foreground(text) {
        return text.to_owned();
    }
    let text = text.replace(" (delivery_mode:foreground)", "");
    without(&text, mentions_foreground)
}

fn strip_foreground_advice(value: &mut Value) {
    match value {
        Value::String(text) => *text = without_foreground(text),
        Value::Array(items) => items.iter_mut().for_each(strip_foreground_advice),
        Value::Object(fields) => {
            for (name, value) in fields {
                if !(matches!(name.as_str(), "mode" | "delivery_mode") && value == "foreground") {
                    strip_foreground_advice(value);
                }
            }
        }
        _ => {}
    }
}

fn without(text: &str, drop: impl Fn(&str) -> bool) -> String {
    text.lines()
        .map(|line| {
            line.split_inclusive(". ")
                .filter(|sentence| !drop(sentence))
                .collect::<String>()
                .trim_end()
                .to_owned()
        })
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Replaces the driver's foreground advice on an action, which the model cannot act on.
/// Window reads keep their own text.
pub(super) fn reword(tool: &str, body: &mut Value, panel: bool) {
    if !chosen(tool) {
        return;
    }
    let hint = body.get_mut("structuredContent").and_then(|structured| {
        let hint = escalates(structured).then(|| {
            if panel {
                "A modal panel may cover the requested point even when the window is frontmost. \
                 HyperNeo did not bring the window forward. Report the panel to Neo for human help, \
                 then read the window again before retrying."
            } else if structured["effect"] == "refused" {
                KEPT
            } else {
                MISSED
            }
        });
        let fields = structured.as_object_mut()?;
        if hint.is_some() {
            fields.remove("escalation");
        }
        if let Some(args) = fields
            .get_mut("next_call")
            .and_then(|call| call.get_mut("arguments"))
            .and_then(Value::as_object_mut)
        {
            args.remove("delivery_mode");
        }
        strip_foreground_advice(structured);
        if let Some(hint) = hint {
            structured["hint"] = json!(hint);
        }
        hint
    });
    let content = body
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten();
    let mut told = false;
    for block in content.filter(|block| block["type"] == "text") {
        if let Some(text) = block["text"].as_str() {
            let kept = without_foreground(text);
            block["text"] = json!(match hint.filter(|_| !told) {
                Some(hint) if kept.is_empty() => hint.to_owned(),
                Some(hint) => format!("{kept}\n{hint}"),
                None => kept,
            });
            told = true;
        }
    }
    if let Some(hint) = hint.filter(|_| !told) {
        let block = json!({"type": "text", "text": hint});
        match body.get_mut("content").and_then(Value::as_array_mut) {
            Some(content) => content.push(block),
            None => body["content"] = json!([block]),
        }
    }
}

/// Drops hints and next calls for driver tools the model cannot call.
pub(super) fn drop_hidden_tools(tool: &str, body: &mut Value) {
    if let Some(structured) = body
        .get_mut("structuredContent")
        .and_then(Value::as_object_mut)
    {
        for key in ["hint", "suggestion"] {
            if let Some(text) = structured.get(key).and_then(Value::as_str) {
                let kept = without(text, names_hidden_tool);
                if kept.is_empty() {
                    structured.remove(key);
                } else {
                    structured.insert(key.into(), json!(kept));
                }
            }
        }
        if structured
            .get("next_call")
            .is_some_and(|call| names_hidden_tool(call["tool"].as_str().unwrap_or_default()))
        {
            structured.remove("next_call");
        }
    }
    if !chosen(tool) && tool != "set_value" {
        return;
    }
    for block in body
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
    {
        if let Some(text) = block["text"].as_str() {
            block["text"] = json!(without(text, names_hidden_tool));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foreground_advice_becomes_a_missed_click_hint() {
        let mut body = json!({
            "content": [{"type": "text", "text": "No change. Retry with delivery_mode:\"foreground\" if allowed.\nSent."}],
            "structuredContent": {"effect": "suspected_noop", "hint": "Retry in foreground.",
                "escalation": {"target": "foreground", "reason": "suspected_noop"},
                "route": "accessibility", "delivery": {"mode": "background"},
                "summary": "No change. Retry with delivery_mode:\"foreground\" if allowed.",
                "next_call": {"tool": "get_window_state", "arguments": {"pid": 42, "window_id": 7,
                    "delivery_mode": "foreground"}}},
        });
        reword("click", &mut body, false);
        assert!(!body.to_string().contains("foreground"), "{body}");
        assert_eq!(
            body["content"][0]["text"],
            format!("No change.\nSent.\n{MISSED}")
        );
        assert_eq!(body["structuredContent"]["hint"], MISSED);
        assert_eq!(
            body["structuredContent"]["next_call"],
            json!({"tool": "get_window_state", "arguments": {"pid": 42, "window_id": 7}})
        );
        assert_eq!(body["structuredContent"]["summary"], "No change.");
        assert!(!wants_foreground(&body, false));
    }

    #[test]
    fn a_refused_key_keeps_the_error_code_and_strips_nested_advice() {
        let mut body = json!({"structuredContent": {
            "effect": "refused", "route": "synthetic_events",
            "error": {"code": "background_unavailable", "hint": "Check the window. Foreground only if allowed."},
            "summary": "No input sent. Retry with delivery_mode:\"foreground\".",
            "next_call": {"tool": "get_window_state", "arguments": {"pid": 42, "window_id": 7,
                "delivery_mode": "background"}}
        }});
        reword("press_key", &mut body, false);
        assert_eq!(body["structuredContent"]["summary"], "No input sent.");
        assert_eq!(
            body["structuredContent"]["error"],
            json!({"code": "background_unavailable", "hint": "Check the window."})
        );
        assert_eq!(
            body["structuredContent"]["next_call"]["arguments"],
            json!({"pid": 42, "window_id": 7})
        );
    }

    #[test]
    fn a_foreground_key_keeps_its_delivery_receipt() {
        let mut body = json!({"structuredContent": {
            "effect": "unverifiable", "route": "synthetic_events",
            "delivery": {"mode": "foreground"},
            "summary": "Pressed Return on pid 42 (delivery_mode:foreground)."
        }});
        reword("press_key", &mut body, false);
        assert_eq!(body["structuredContent"]["delivery"]["mode"], "foreground");
        assert_eq!(
            body["structuredContent"]["summary"],
            "Pressed Return on pid 42."
        );
    }

    #[test]
    fn hints_for_hidden_tools_are_dropped() {
        let mut body = json!({
            "content": [{"type": "text", "text": "Clicked. Send known next actions in one run_steps call. Done."}],
            "structuredContent": {"effect": "confirmed",
                "hint": "Read the window. Send known next actions in one run_steps call with observe:{}.",
                "next_call": {"tool": "verify_state", "arguments": {}}},
        });
        drop_hidden_tools("click", &mut body);
        assert_eq!(body["content"][0]["text"], "Clicked. Done.");
        assert_eq!(body["structuredContent"]["hint"], "Read the window.");
        assert!(body["structuredContent"].get("next_call").is_none());
        let mut tree = json!({"content": [{"type": "text", "text": "- [3] AXStaticText \"run_steps docs\""}],
            "structuredContent": {"next_call": {"tool": "get_window_state"}}});
        let before = tree.clone();
        drop_hidden_tools("get_window_state", &mut tree);
        assert_eq!(tree, before);
    }

    #[test]
    fn nested_background_refusal_only_retries_a_refused_pixel_without_other_advice() {
        let mut body = json!({"structuredContent": {
            "error": {"code": "background_unavailable"}, "effect": "unverifiable"
        }});
        assert!(!wants_foreground(&body, true));
        body["structuredContent"]["effect"] = json!("refused");
        assert!(wants_foreground(&body, true));
        assert!(!wants_foreground(&body, false));
        body["structuredContent"]["escalation"] = json!({"target": "page"});
        assert!(!wants_foreground(&body, true));
        body["structuredContent"]["escalation"] = Value::Null;
        body["structuredContent"]["code"] = json!("target_unverified");
        assert!(!wants_foreground(&body, true));
    }

    #[test]
    fn a_raised_window_under_its_own_menu_is_in_front() {
        let target = json!({"instance": {"pid": 42}, "window_id": 7});
        let reply = |focused: u64, active: bool| {
            json!({"isError": true, "structuredContent": {
                "code": "bring_to_front_exact_window_unverified", "pid": 42, "window_id": 7,
                "activated": false, "process_activated": active,
                "exact_window_effect": {"verified": false, "focused": focused == 7,
                    "front_in_process_on_display": false, "target_visible_ordinary": true,
                    "unobstructed": false},
                "observed": {"frontmost_pid": if active { json!(42) } else { Value::Null },
                    "focused_window_id": focused, "process_front_window_on_display": 8}}})
        };
        let mut raised = reply(7, true);
        let mut unknown = raised.clone();
        record_raise(&mut unknown, &target, false);
        assert_eq!(unknown["isError"], true);
        record_raise(&mut raised, &target, true);
        assert_eq!(raised["isError"], false, "{raised}");
        assert_eq!(raised["structuredContent"]["activated"], true);
        assert_eq!(raised["structuredContent"]["unobstructed"], false);
        for mut behind in [reply(8, true), reply(7, false)] {
            record_raise(&mut behind, &target, true);
            assert_eq!(behind["isError"], true, "{behind}");
        }
    }

    #[tokio::test]
    async fn safari_pixels_require_a_confirmed_front_window() {
        let args = json!({"pid":42,"window_id":7,"x":12,"y":34});
        let by = tokio::time::Instant::now();
        let token = json!({"pid":42,"window_id":7,"element_token":"s00000009:4"});
        for tool in ["click", "double_click", "right_click"] {
            for bundle in ["com.apple.Safari", "com.apple.SafariTechnologyPreview"] {
                assert!(may_raise(bundle, tool, &args, by).await);
                assert!(!may_raise(bundle, tool, &token, by).await);
            }
            assert!(!may_raise("com.apple.finder", tool, &args, by).await);
        }
        assert!(!may_raise("com.apple.Safari", "scroll", &args, by).await);
    }

    #[test]
    fn foreground_escalation_requires_refusal() {
        let mut missing = json!({"structuredContent":{"code":"background_unavailable"}});
        assert!(!wants_foreground(&missing, true));
        missing["structuredContent"]["effect"] = json!("refused");
        assert!(wants_foreground(&missing, true));
        assert!(!wants_foreground(&missing, false));
        let refused = |effect: &str| json!({"structuredContent": {"effect": effect, "escalation": {"recommended": "foreground"}}});
        let foreground = |body: &Value| wants_foreground(body, false);
        assert!(foreground(&refused("refused")));
        assert!(!foreground(&refused("unverifiable")));
        let contract = |effect: &str, reason: &str| {
            json!({"structuredContent": {"effect": effect,
                "escalation": {"target": "foreground", "reason": reason}}})
        };
        assert!(foreground(&contract("refused", "delivery_failed")));
        assert!(!foreground(&contract("unverifiable", "delivery_failed")));
        let mut noop = contract("suspected_noop", "suspected_noop");
        assert!(!foreground(&noop));
        reword("click", &mut noop, false);
        assert_eq!(
            noop["structuredContent"],
            json!({"effect": "suspected_noop", "hint": MISSED})
        );
        let mut other = contract("refused", "window_not_foreground");
        other["structuredContent"]["escalation"]["target"] = json!("page");
        assert!(!foreground(&other));
        let mut pixel = contract("suspected_noop", "suspected_noop");
        pixel["structuredContent"]["escalation"]["target"] = json!("pixel");
        assert!(!foreground(&pixel));
        let unchanged = pixel.clone();
        reword("click", &mut pixel, false);
        assert_eq!(pixel, unchanged);
        let mut body = refused("refused");
        reword("click", &mut body, false);
        assert_eq!(body["content"][0]["text"], KEPT);
        let mut px = json!({"structuredContent": {"effect": "suspected_noop",
            "escalation": {"recommended": "px"}}});
        let before = px.clone();
        reword("click", &mut px, false);
        let mut read = contract("refused", "ax_window_unresolved");
        let unchanged = read.clone();
        reword("get_window_state", &mut read, false);
        assert_eq!(read, unchanged);
        assert_eq!(px, before);
    }

    #[test]
    fn a_screenshot_only_result_keeps_its_screenshot() {
        let image = json!({"type": "image", "data": "AAAA", "mimeType": "image/png"});
        let mut body = json!({"content": [image],
            "structuredContent": {"effect": "suspected_noop",
                "escalation": {"target": "foreground", "reason": "suspected_noop"}}});
        reword("click", &mut body, false);
        assert_eq!(
            body["content"],
            json!([image, {"type": "text", "text": MISSED}])
        );
    }
}
