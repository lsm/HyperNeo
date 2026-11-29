use serde_json::{json, Value};

/// Seconds without keyboard or mouse input before HyperNeo may bring a window forward.
#[cfg(not(test))]
const AWAY: f64 = 5.0;
const MISSED: &str = "You may have missed: check the screenshot, or click by element_token.";
const KEPT: &str = "The person is using this Mac, so this stays in the background: \
                    act by element_token, or try again later.";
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

/// Whether nobody has touched the keyboard or mouse for a while.
#[cfg(not(test))]
pub(super) fn person_away(_: &Value) -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, kind: u32) -> f64;
    }
    // kCGEventSourceStateHIDSystemState, kCGAnyInputEventType
    unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) >= AWAY }
}

#[cfg(test)]
pub(super) fn person_away(arguments: &Value) -> bool {
    arguments["fixture_away"] == true
}

fn escalates(structured: &Value) -> bool {
    structured["escalation"].to_string().contains("foreground")
}

/// The driver refused background input before sending any, and asks for foreground.
pub(super) fn wants_foreground(body: &Value) -> bool {
    let structured = &body["structuredContent"];
    structured["effect"] == "refused" && escalates(structured)
}

fn without_foreground(text: &str) -> String {
    text.lines()
        .map(|line| {
            line.split_inclusive(". ")
                .filter(|sentence| !sentence.contains("foreground"))
                .collect::<String>()
                .trim_end()
                .to_owned()
        })
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Replaces the driver's foreground advice, which the model cannot act on.
pub(super) fn reword(body: &mut Value) {
    if !escalates(&body["structuredContent"]) {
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
        body["content"] = json!([{"type": "text", "text": hint}]);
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
                "escalation": {"recommended": "foreground"}, "next_call": {"tool": "get_window_state"}},
        });
        reword(&mut body);
        assert!(!body.to_string().contains("foreground"), "{body}");
        assert_eq!(
            body["content"][0]["text"],
            format!("No change.\nSent.\n{MISSED}")
        );
        assert_eq!(body["structuredContent"]["hint"], MISSED);
        assert_eq!(
            body["structuredContent"]["next_call"]["tool"],
            "get_window_state"
        );
        assert!(!wants_foreground(&body));
    }

    #[test]
    fn only_a_refusal_asks_for_foreground() {
        let refused = |effect: &str| json!({"structuredContent": {"effect": effect, "escalation": {"recommended": "foreground"}}});
        assert!(wants_foreground(&refused("refused")));
        assert!(!wants_foreground(&refused("unverifiable")));
        let mut body = refused("refused");
        reword(&mut body);
        assert_eq!(body["content"][0]["text"], KEPT);
        let mut px = json!({"structuredContent": {"effect": "suspected_noop",
            "escalation": {"recommended": "px"}}});
        let before = px.clone();
        reword(&mut px);
        assert_eq!(px, before);
    }
}
