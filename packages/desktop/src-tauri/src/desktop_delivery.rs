use serde_json::{json, Value};

/// Seconds without keyboard or mouse input before HyperNeo may bring a window forward.
const AWAY: f64 = 5.0;
const MISSED: &str = "Check the window for the expected change before repeating the action.";
const KEPT: &str = "This cannot be done in the background, and HyperNeo did not bring the \
                    window forward: act by element_token, or try again later.";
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

fn element_press(tool: &str, arguments: &Value) -> bool {
    tool == "click"
        && arguments["element_token"].is_string()
        && arguments["button"]
            .as_str()
            .is_none_or(|button| button == "left")
        && arguments["action"].as_str().is_none_or(|action| {
            ["press", "click", "AXPress", "AXClick"]
                .iter()
                .any(|press| action.eq_ignore_ascii_case(press))
        })
}

fn chromium_browser(bundle: &str) -> bool {
    matches!(
        bundle.to_ascii_lowercase().as_str(),
        "org.chromium.chromium"
            | "com.google.chrome"
            | "com.google.chrome.beta"
            | "com.google.chrome.dev"
            | "com.google.chrome.canary"
            | "company.thebrowser.browser"
            | "com.microsoft.edgemac"
            | "com.brave.browser"
            | "com.vivaldi.vivaldi"
            | "com.operasoftware.opera"
    )
}

/// A sampled copy press can use clipboard evidence when the driver cannot verify its effect.
pub(super) fn wants_foreground(
    tool: &str,
    arguments: &Value,
    body: &Value,
    repeatable: bool,
    copy_target: Option<&str>,
) -> bool {
    let structured = &body["structuredContent"];
    let escalation = &structured["escalation"];
    if repeatable
        && structured["effect"] == "unverifiable"
        && escalation
            .get("target")
            .or_else(|| escalation.get("recommended"))
            .is_none_or(|route| route == "foreground")
        && copy_target.is_some_and(chromium_browser)
        && element_press(tool, arguments)
    {
        return true;
    }
    escalates(structured)
        && match structured["effect"].as_str() {
            Some("refused") => true,
            Some("suspected_noop") if repeatable => element_press(tool, arguments),
            // The driver gives an unverifiable key a foreground escalation only for Chromium/Electron.
            Some("unverifiable") if repeatable => {
                tool == "press_key" && arguments["window_id"].is_u64()
            }
            _ => false,
        }
}

pub(super) fn raise_receipt(body: &mut Value, target: &Value) {
    let result = &body["structuredContent"];
    let pid = &target["instance"]["pid"];
    let window = &target["window_id"];
    let observed = &result["observed"];
    let focused = &observed["focused_window_id"];
    let frontmost = (observed["frontmost_pid"] == *pid
        && focused.as_u64().is_some_and(|id| id > 0))
    .then(|| json!({"pid": pid, "window_id": focused}));
    let verified = body["isError"] != true
        && result["pid"] == *pid
        && result["window_id"] == *window
        && result["activated"] == true
        && result["exact_window_effect"]["verified"] == true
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

pub(super) async fn input_receipt(
    body: &mut Value,
    target: &Value,
    foreground: bool,
    deadline: tokio::time::Instant,
) {
    let Some(pid) = target["instance"]["pid"].as_i64() else {
        return;
    };
    let by = deadline.min(tokio::time::Instant::now() + std::time::Duration::from_millis(300));
    let frontmost = tokio::time::timeout_at(
        by,
        tokio::task::spawn_blocking(move || focused_window(pid as i32)),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten();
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
pub(super) fn reword(tool: &str, body: &mut Value) {
    if !chosen(tool) {
        return;
    }
    let hint = body.get_mut("structuredContent").and_then(|structured| {
        let hint = escalates(structured).then(|| {
            if structured["effect"] == "refused" {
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
        reword("click", &mut body);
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
        assert!(!wants_foreground(
            "click",
            &json!({"element_token": "s00000001:2"}),
            &body,
            true,
            None,
        ));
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
        reword("press_key", &mut body);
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
        reword("press_key", &mut body);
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
    fn foreground_escalation_covers_refusals_and_missed_presses() {
        let refused = |effect: &str| json!({"structuredContent": {"effect": effect, "escalation": {"recommended": "foreground"}}});
        let foreground = |body: &Value| wants_foreground("click", &Value::Null, body, false, None);
        assert!(foreground(&refused("refused")));
        assert!(!foreground(&refused("unverifiable")));
        let contract = |effect: &str, reason: &str| {
            json!({"structuredContent": {"effect": effect,
                "escalation": {"target": "foreground", "reason": reason}}})
        };
        assert!(foreground(&contract("refused", "delivery_failed")));
        assert!(!foreground(&contract("unverifiable", "delivery_failed")));
        let mut noop = contract("suspected_noop", "suspected_noop");
        let press = json!({"element_token": "s00000001:2"});
        assert!(!wants_foreground("click", &press, &noop, false, None));
        assert!(wants_foreground("click", &press, &noop, true, None));
        reword("click", &mut noop);
        assert_eq!(
            noop["structuredContent"],
            json!({"effect": "suspected_noop", "hint": MISSED})
        );
        let mut other = contract("refused", "window_not_foreground");
        other["structuredContent"]["escalation"]["target"] = json!("page");
        assert!(!foreground(&other));
        let mut pixel = contract("suspected_noop", "suspected_noop");
        pixel["structuredContent"]["escalation"]["target"] = json!("pixel");
        assert!(!wants_foreground("click", &press, &pixel, true, None));
        let unchanged = pixel.clone();
        reword("click", &mut pixel);
        assert_eq!(pixel, unchanged);
        let mut body = refused("refused");
        reword("click", &mut body);
        assert_eq!(body["content"][0]["text"], KEPT);
        let mut px = json!({"structuredContent": {"effect": "suspected_noop",
            "escalation": {"recommended": "px"}}});
        let before = px.clone();
        reword("click", &mut px);
        let mut read = contract("refused", "ax_window_unresolved");
        let unchanged = read.clone();
        reword("get_window_state", &mut read);
        assert_eq!(read, unchanged);
        assert_eq!(px, before);
    }

    #[test]
    fn a_screenshot_only_result_keeps_its_screenshot() {
        let image = json!({"type": "image", "data": "AAAA", "mimeType": "image/png"});
        let mut body = json!({"content": [image],
            "structuredContent": {"effect": "suspected_noop",
                "escalation": {"target": "foreground", "reason": "suspected_noop"}}});
        reword("click", &mut body);
        assert_eq!(
            body["content"],
            json!([image, {"type": "text", "text": MISSED}])
        );
    }
}
