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

/// A refused action or a likely missed accessibility press can ask for foreground delivery.
pub(super) fn wants_foreground(tool: &str, arguments: &Value, body: &Value) -> bool {
    let structured = &body["structuredContent"];
    escalates(structured)
        && match structured["effect"].as_str() {
            Some("refused") => true,
            Some("suspected_noop") => {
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
            _ => false,
        }
}

/// Driver tools HyperNeo does not expose, which driver hints still name.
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
    without(text, |sentence| sentence.contains("foreground"))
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
    if !chosen(tool) || !escalates(&body["structuredContent"]) {
        return;
    }
    let Some(structured) = body
        .get_mut("structuredContent")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    let hint = if structured.get("effect") == Some(&json!("refused")) {
        KEPT
    } else {
        MISSED
    };
    structured.remove("escalation");
    if structured
        .get("suggestion")
        .is_some_and(|suggestion| suggestion.to_string().contains("foreground"))
    {
        structured.insert("suggestion".into(), json!(hint));
    }
    structured.insert("hint".into(), json!(hint));
    let content = body
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten();
    let mut told = false;
    for block in content.filter(|block| block["type"] == "text") {
        if let Some(text) = block["text"].as_str() {
            let kept = without_foreground(text);
            block["text"] = json!(match (told, kept.is_empty()) {
                (true, _) => kept,
                (false, true) => hint.to_owned(),
                (false, false) => format!("{kept}\n{hint}"),
            });
            told = true;
        }
    }
    if !told {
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
    if !chosen(tool) {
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
            &body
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
        let foreground = |body: &Value| wants_foreground("click", &Value::Null, body);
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
        assert!(wants_foreground("click", &press, &noop));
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
        assert!(!wants_foreground("click", &press, &pixel));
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
