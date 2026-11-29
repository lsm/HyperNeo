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

/// Window bounds in screen points and points per screenshot pixel of the worker's last read.
pub(super) type Frame = [f64; 6];

fn bounds(structured: &Value) -> Option<[f64; 4]> {
    if structured["screenshot_frame_valid"] != true {
        return None;
    }
    let bounds = &structured["window_bounds"];
    let positive = |value: &Value| value.as_f64().filter(|value| *value > 0.0);
    Some([
        bounds["x"].as_f64()?,
        bounds["y"].as_f64()?,
        positive(&bounds["width"])?,
        positive(&bounds["height"])?,
    ])
}

pub(super) fn frame(body: &Value) -> Option<(u64, Frame)> {
    let structured = &body["structuredContent"];
    let [x, y, width, height] = bounds(structured)?;
    let pixels = |key: &str| structured[key].as_f64().filter(|value| *value > 0.0);
    Some((
        structured["window_id"].as_u64()?,
        [
            x,
            y,
            width,
            height,
            width / pixels("screenshot_width")?,
            height / pixels("screenshot_height")?,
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

/// The read that lists the window's controls with their frames, and its current bounds.
pub(super) fn read(arguments: &Value) -> Value {
    json!({
        "pid": arguments["pid"],
        "window_id": arguments["window_id"],
        "session": SESSION,
        "tree_format": "elements",
        "max_image_dimension": 64,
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

/// The token of the control a click just missed, or none when it hit a control or field,
/// was not close, or the window moved since the worker's screenshot. In a web window only
/// page controls count, not the browser's chrome.
pub(super) fn nearest(read: &Value, frame: Frame, pixel: (f64, f64)) -> Option<String> {
    let now = bounds(&read["structuredContent"])?;
    if now
        .iter()
        .zip(&frame)
        .any(|(now, then)| (now - then).abs() > 0.5)
    {
        return None;
    }
    let point = (frame[0] + pixel.0 * frame[4], frame[1] + pixel.1 * frame[5]);
    let elements = read["structuredContent"]["elements"].as_array()?;
    let web = elements
        .iter()
        .any(|element| element["in_web_content"] == true);
    let mut best: Option<(f64, &str)> = None;
    for element in elements {
        let role = element["role"].as_str().unwrap_or_default();
        let Some(away) = distance(point, &element["frame"]) else {
            continue;
        };
        let clickable = CLICKABLE.contains(&role);
        if away == 0.0 && (clickable || INPUTS.contains(&role)) {
            return None;
        }
        let Some(token) = element["element_token"].as_str() else {
            continue;
        };
        let window_button = element["depth"].as_u64().is_some_and(|depth| depth <= 1)
            && element["label"].as_str().is_none_or(str::is_empty);
        if clickable
            && !window_button
            && (!web || element["in_web_content"] == true)
            && away <= REACH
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

    const SCREEN: Frame = [0.0, 0.0, 1000.0, 1000.0, 1.0, 1.0];

    fn read_with(elements: Value) -> Value {
        json!({"structuredContent": {"elements": elements, "screenshot_frame_valid": true,
            "window_bounds": {"x": 0, "y": 0, "width": 1000, "height": 1000}}})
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
        assert_eq!((window, frame), (7, [100.0, 50.0, 800.0, 600.0, 0.5, 0.5]));
        let mut read = read_with(json!([
            element("AXStaticText", "s1:3", 200.0, 100.0, 300.0, 20.0),
            element("AXButton", "s1:4", 200.0, 130.0, 200.0, 30.0),
            element("AXLink", "s1:5", 200.0, 400.0, 100.0, 20.0),
        ]));
        read["structuredContent"]["window_bounds"] =
            body["structuredContent"]["window_bounds"].clone();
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
    fn a_window_that_moved_since_the_screenshot_is_not_aimed() {
        let mut read = read_with(json!([element(
            "AXButton", "s1:1", 200.0, 130.0, 200.0, 30.0
        )]));
        assert_eq!(
            nearest(&read, SCREEN, (300.0, 165.0)).as_deref(),
            Some("s1:1")
        );
        read["structuredContent"]["window_bounds"]["x"] = json!(40);
        assert_eq!(nearest(&read, SCREEN, (300.0, 165.0)), None);
        read["structuredContent"]["screenshot_frame_valid"] = json!(false);
        assert_eq!(nearest(&read, SCREEN, (300.0, 165.0)), None);
    }

    #[test]
    fn a_click_in_a_field_or_beside_browser_chrome_is_left_alone() {
        let page = |mut element: Value| {
            element["in_web_content"] = json!(true);
            element
        };
        let read = read_with(json!([
            element("AXTextField", "s1:1", 300.0, 10.0, 400.0, 30.0),
            element("AXButton", "s1:2", 720.0, 10.0, 30.0, 30.0),
            page(element("AXTextField", "s1:4", 100.0, 200.0, 300.0, 30.0)),
            page(element("AXButton", "s1:5", 410.0, 200.0, 80.0, 30.0)),
        ]));
        assert_eq!(nearest(&read, SCREEN, (395.0, 215.0)), None);
        assert_eq!(nearest(&read, SCREEN, (705.0, 25.0)), None);
        assert_eq!(
            nearest(&read, SCREEN, (450.0, 240.0)).as_deref(),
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
        assert_eq!(nearest(&read, SCREEN, (30.0, 17.0)), None);
        assert_eq!(
            nearest(&read, SCREEN, (80.0, 70.0)).as_deref(),
            Some("s1:2")
        );
    }

    #[test]
    fn a_click_inside_a_control_or_by_token_is_left_alone() {
        let read = read_with(json!([
            element("AXRadioButton", "s1:1", 10.0, 10.0, 16.0, 16.0),
            element("AXRadioButton", "s1:2", 10.0, 40.0, 16.0, 16.0),
        ]));
        assert_eq!(nearest(&read, SCREEN, (12.0, 12.0)), None);
        assert_eq!(
            nearest(&read, SCREEN, (-5.0, 45.0)).as_deref(),
            Some("s1:2")
        );
        assert_eq!(
            target(&json!({"window_id": 7, "x": 1, "y": 1, "element_token": "s1:2"})),
            None
        );
    }
}
