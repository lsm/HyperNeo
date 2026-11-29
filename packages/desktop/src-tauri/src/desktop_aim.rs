use serde_json::{json, Value};

/// The driver session HyperNeo reads controls in, so the worker's own element tokens stay valid.
pub(super) const SESSION: &str = "hyperneo-aim";
/// How far, in points, a click may land from a control and still press it.
const REACH: f64 = 24.0;
const CLICKABLE: [&str; 8] = [
    "AXButton",
    "AXRadioButton",
    "AXCheckBox",
    "AXLink",
    "AXPopUpButton",
    "AXMenuButton",
    "AXDisclosureTriangle",
    "AXMenuItem",
];
/// Fields a click inside is meant for, even beside a button.
const INPUTS: [&str; 5] = [
    "AXTextField",
    "AXTextArea",
    "AXComboBox",
    "AXSearchField",
    "AXSlider",
];

/// Screen origin and points per screenshot pixel of the worker's last read of a window.
pub(super) type Frame = [f64; 4];

pub(super) fn frame(body: &Value) -> Option<(u64, Frame)> {
    let structured = &body["structuredContent"];
    if structured["screenshot_frame_valid"] != true {
        return None;
    }
    let bounds = &structured["window_bounds"];
    let number = |value: &Value| value.as_f64().filter(|value| *value > 0.0);
    Some((
        structured["window_id"].as_u64()?,
        [
            bounds["x"].as_f64()?,
            bounds["y"].as_f64()?,
            number(&bounds["width"])? / number(&structured["screenshot_width"])?,
            number(&bounds["height"])? / number(&structured["screenshot_height"])?,
        ],
    ))
}

/// The pixel point of a coordinate click, when it has one and no element token.
pub(super) fn target(arguments: &Value) -> Option<(u64, f64, f64)> {
    if !arguments["element_token"].is_null() {
        return None;
    }
    Some((
        arguments["window_id"].as_u64()?,
        arguments["x"].as_f64()?,
        arguments["y"].as_f64()?,
    ))
}

/// The read that lists the window's controls with their frames.
pub(super) fn read(arguments: &Value) -> Value {
    json!({
        "pid": arguments["pid"],
        "window_id": arguments["window_id"],
        "session": SESSION,
        "tree_format": "elements",
        "include_screenshot": false,
        "max_elements": 600,
    })
}

fn distance(point: (f64, f64), frame: &Value) -> Option<f64> {
    let (x, y, w, h) = (
        frame["x"].as_f64()?,
        frame["y"].as_f64()?,
        frame["w"].as_f64()?,
        frame["h"].as_f64()?,
    );
    let dx = (x - point.0).max(point.0 - (x + w)).max(0.0);
    let dy = (y - point.1).max(point.1 - (y + h)).max(0.0);
    Some(dx.hypot(dy))
}

fn center(frame: &Value) -> Option<(f64, f64)> {
    Some((
        frame["x"].as_f64()? + frame["w"].as_f64()? / 2.0,
        frame["y"].as_f64()? + frame["h"].as_f64()? / 2.0,
    ))
}

/// The token of the control a click just missed, or none when it hit a control or field
/// or was not close. In a web window only page controls count, not the browser's chrome.
pub(super) fn nearest(read: &Value, frame: Frame, pixel: (f64, f64)) -> Option<String> {
    let point = (frame[0] + pixel.0 * frame[2], frame[1] + pixel.1 * frame[3]);
    let elements = read["structuredContent"]["elements"].as_array()?;
    let role = |element: &Value| element["role"].as_str().unwrap_or_default().to_owned();
    let pages: Vec<&Value> = elements
        .iter()
        .filter(|element| role(element) == "AXWebArea")
        .map(|element| &element["frame"])
        .collect();
    let on_page = |frame: &Value| {
        pages.is_empty()
            || center(frame)
                .is_some_and(|center| pages.iter().any(|page| distance(center, page) == Some(0.0)))
    };
    let mut best: Option<(f64, &str)> = None;
    for element in elements {
        let role = role(element);
        let Some(away) = distance(point, &element["frame"]) else {
            continue;
        };
        let clickable = CLICKABLE.contains(&role.as_str());
        if away == 0.0 && (clickable || INPUTS.contains(&role.as_str())) {
            return None;
        }
        let Some(token) = element["element_token"].as_str() else {
            continue;
        };
        let window_button = element["depth"].as_u64().is_some_and(|depth| depth <= 1)
            && element["label"].as_str().is_none_or(str::is_empty);
        if clickable
            && !window_button
            && away <= REACH
            && on_page(&element["frame"])
            && best.is_none_or(|(closest, _)| away < closest)
        {
            best = Some((away, token));
        }
    }
    best.map(|(_, token)| token.to_owned())
}

/// The click, pressing `token` in HyperNeo's session instead of the pixel point.
pub(super) fn aimed(arguments: &Value, token: &str) -> Value {
    let mut aimed = arguments.clone();
    if let Some(fields) = aimed.as_object_mut() {
        fields.remove("x");
        fields.remove("y");
        fields.insert("element_token".into(), json!(token));
        fields.insert("session".into(), json!(SESSION));
    }
    aimed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_with(elements: Value) -> Value {
        json!({"structuredContent": {"elements": elements}})
    }

    fn element(role: &str, token: &str, x: f64, y: f64, w: f64, h: f64) -> Value {
        json!({"role": role, "element_token": token, "frame": {"x": x, "y": y, "w": w, "h": h}})
    }

    #[test]
    fn a_click_on_text_beside_a_button_presses_the_button() {
        let body = json!({"structuredContent": {"window_id": 7, "screenshot_frame_valid": true,
            "window_bounds": {"x": 100, "y": 50, "width": 800, "height": 600},
            "screenshot_width": 1600, "screenshot_height": 1200}});
        let (window, frame) = frame(&body).unwrap();
        assert_eq!((window, frame), (7, [100.0, 50.0, 0.5, 0.5]));
        let read = read_with(json!([
            element("AXStaticText", "s1:3", 200.0, 100.0, 300.0, 20.0),
            element("AXButton", "s1:4", 200.0, 130.0, 200.0, 30.0),
            element("AXLink", "s1:5", 200.0, 400.0, 100.0, 20.0),
        ]));
        assert_eq!(
            nearest(&read, frame, (400.0, 230.0)).as_deref(),
            Some("s1:4")
        );
        assert_eq!(nearest(&read, frame, (400.0, 280.0)), None);
        assert_eq!(nearest(&read, frame, (400.0, 100.0)), None);
        let click = json!({"pid": 42, "window_id": 7, "x": 400, "y": 230});
        assert_eq!(target(&click), Some((7, 400.0, 230.0)));
        assert_eq!(
            aimed(&click, "s1:4"),
            json!({"pid": 42, "window_id": 7, "element_token": "s1:4", "session": SESSION})
        );
    }

    #[test]
    fn a_click_in_a_field_or_beside_browser_chrome_is_left_alone() {
        let read = read_with(json!([
            element("AXTextField", "s1:1", 300.0, 10.0, 400.0, 30.0),
            element("AXButton", "s1:2", 720.0, 10.0, 30.0, 30.0),
            element("AXWebArea", "s1:3", 0.0, 100.0, 1000.0, 800.0),
            element("AXTextField", "s1:4", 100.0, 200.0, 300.0, 30.0),
            element("AXButton", "s1:5", 410.0, 200.0, 80.0, 30.0),
        ]));
        let frame = [0.0, 0.0, 1.0, 1.0];
        assert_eq!(nearest(&read, frame, (395.0, 215.0)), None);
        assert_eq!(nearest(&read, frame, (705.0, 25.0)), None);
        assert_eq!(
            nearest(&read, frame, (450.0, 240.0)).as_deref(),
            Some("s1:5")
        );
    }

    #[test]
    fn a_click_beside_a_window_button_is_left_alone() {
        let mut close = element("AXButton", "s1:1", 10.0, 10.0, 14.0, 14.0);
        close["depth"] = json!(1);
        let mut save = element("AXButton", "s1:2", 10.0, 60.0, 60.0, 24.0);
        save["depth"] = json!(1);
        save["label"] = json!("Save");
        let read = read_with(json!([close, save]));
        let frame = [0.0, 0.0, 1.0, 1.0];
        assert_eq!(nearest(&read, frame, (30.0, 17.0)), None);
        assert_eq!(nearest(&read, frame, (80.0, 70.0)).as_deref(), Some("s1:2"));
    }

    #[test]
    fn a_click_inside_a_control_or_by_token_is_left_alone() {
        let read = read_with(json!([
            element("AXRadioButton", "s1:1", 10.0, 10.0, 16.0, 16.0),
            element("AXRadioButton", "s1:2", 10.0, 40.0, 16.0, 16.0),
        ]));
        let frame = [0.0, 0.0, 1.0, 1.0];
        assert_eq!(nearest(&read, frame, (12.0, 12.0)), None);
        assert_eq!(nearest(&read, frame, (-5.0, 45.0)).as_deref(), Some("s1:2"));
        assert_eq!(
            target(&json!({"window_id": 7, "x": 1, "y": 1, "element_token": "s1:2"})),
            None
        );
    }
}
