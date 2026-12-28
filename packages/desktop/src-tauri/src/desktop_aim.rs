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

/// The window, when named, and the screenshot pixels a coordinate pointer action lands on.
pub(super) fn landing(tool: &str, arguments: &Value) -> Option<(Option<u64>, Vec<(f64, f64)>)> {
    let at = |x: &str, y: &str| Some((arguments[x].as_f64()?, arguments[y].as_f64()?));
    let pixels = match tool {
        "drag" => vec![at("from_x", "from_y")?, at("to_x", "to_y")?],
        "click" | "double_click" | "right_click" if arguments["element_token"].is_null() => {
            vec![at("x", "y")?]
        }
        _ => return None,
    };
    Some((arguments["window_id"].as_u64(), pixels))
}

fn point(frame: Frame, pixel: (f64, f64)) -> (f64, f64) {
    (frame[0] + pixel.0 * frame[4], frame[1] + pixel.1 * frame[5])
}

#[derive(PartialEq)]
pub(super) enum Clearance {
    Clear,
    Panel,
    Blocked,
}

/// Whether the window listing shows no other window over any point the action lands on,
/// which a foreground action would raise the window above. Unknown stacking, bounds or on-screen
/// state, or a window that moved since the worker's screenshot, counts as covered.
pub(super) fn clearance(
    listing: &Value,
    window: u64,
    frame: Frame,
    pixels: &[(f64, f64)],
) -> Clearance {
    let Some(windows) = listing["structuredContent"]["windows"].as_array() else {
        return Clearance::Blocked;
    };
    let Some(target) = windows
        .iter()
        .find(|listed| listed["window_id"].as_u64() == Some(window))
    else {
        return Clearance::Blocked;
    };
    let moved = ["x", "y", "width", "height"]
        .iter()
        .zip(&frame)
        .any(|(key, then)| {
            target["bounds"][key]
                .as_f64()
                .is_none_or(|now| (now - then).abs() > 0.5)
        });
    if moved {
        return Clearance::Blocked;
    }
    let Some(z) = target["z_index"].as_i64() else {
        return Clearance::Blocked;
    };
    let cover = windows.iter().find(|other| {
        let bounds = &other["bounds"];
        let within = |start: &str, size: &str, at: f64| {
            bounds[start]
                .as_f64()
                .zip(bounds[size].as_f64())
                .is_none_or(|(start, size)| at >= start && at < start + size)
        };
        other["window_id"] != target["window_id"]
            && other["is_on_screen"] != false
            && other["z_index"].as_i64().is_none_or(|above| above > z)
            && pixels.iter().any(|&pixel| {
                let (x, y) = point(frame, pixel);
                within("x", "width", x) && within("y", "height", y)
            })
    });
    match cover {
        None => Clearance::Clear,
        Some(other) if other["layer"] == 8 => Clearance::Panel,
        Some(_) => Clearance::Blocked,
    }
}

/// Whether the window sits on another Space, or ordinary windows above it cover all
/// of it, so an app that stops painting while unseen, such as Firefox or Safari, shows a stale
/// or blank frame. Unknown values count as
/// visible, so HyperNeo never raises a window on a guess.
pub(super) fn hidden(listing: &Value, window: u64) -> bool {
    let rect = |listed: &Value| {
        let bounds = &listed["bounds"];
        let [x, y, w, h] = ["x", "y", "width", "height"].map(|key| bounds[key].as_f64());
        Some([x?, y?, x? + w?, y? + h?])
    };
    let Some(windows) = listing["structuredContent"]["windows"].as_array() else {
        return false;
    };
    let Some(target) = windows
        .iter()
        .find(|listed| listed["window_id"].as_u64() == Some(window))
    else {
        return false;
    };
    if target["on_current_space"] == false {
        return true;
    }
    let (Some(area), Some(z)) = (rect(target), target["z_index"].as_i64()) else {
        return false;
    };
    let covers: Vec<[f64; 4]> = windows
        .iter()
        .filter(|other| {
            other["window_id"].as_u64().is_some_and(|id| id != window)
                && other["layer"] == 0
                && other["is_on_screen"] == true
                && other["z_index"].as_i64().is_some_and(|above| above > z)
        })
        .filter_map(rect)
        .collect();
    let edges = |low: usize, high: usize| {
        let mut edges: Vec<f64> = covers
            .iter()
            .flat_map(|cover| [cover[low], cover[high]])
            .chain([area[low], area[high]])
            .filter(|edge| *edge >= area[low] && *edge <= area[high])
            .collect();
        edges.sort_by(f64::total_cmp);
        edges.dedup();
        edges
    };
    let (xs, ys) = (edges(0, 2), edges(1, 3));
    area[0] < area[2]
        && area[1] < area[3]
        && xs.windows(2).all(|x| {
            ys.windows(2).all(|y| {
                let (mx, my) = ((x[0] + x[1]) / 2.0, (y[0] + y[1]) / 2.0);
                covers
                    .iter()
                    .any(|cover| mx > cover[0] && mx < cover[2] && my > cover[1] && my < cover[3])
            })
        })
}

pub(super) struct Options {
    pub token: bool,
    pub nearby: bool,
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

/// Roles whose frame is the visible part of what they hold. A read collapses an unnamed
/// scroll area, so a web area, list or table above the row stands in for it.
const CLIPS: [&str; 5] = [
    "AXWebArea",
    "AXScrollArea",
    "AXList",
    "AXTable",
    "AXOutline",
];

/// Whether the centre of a read row lies in the window and in every clipping row above it, so
/// pressing it reaches what the person sees. A row or bound without a frame counts as visible.
pub(super) fn visible(read: &Value, row: &Value) -> bool {
    let rect = |frame: &Value, w: &str, h: &str| {
        let size = |key| frame[key].as_f64().filter(|size| *size > 0.0);
        Some([
            frame["x"].as_f64()?,
            frame["y"].as_f64()?,
            size(w)?,
            size(h)?,
        ])
    };
    let Some([x, y, w, h]) = rect(&row["frame"], "w", "h") else {
        return true;
    };
    let centre = (x + w / 2.0, y + h / 2.0);
    let holds = |area: Option<[f64; 4]>| {
        area.is_none_or(|[x, y, w, h]| {
            centre.0 >= x && centre.0 < x + w && centre.1 >= y && centre.1 < y + h
        })
    };
    let read = &read["structuredContent"];
    if !holds(rect(&read["window_bounds"], "width", "height")) {
        return false;
    }
    let rows = read["elements"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut parent = row["parent_index"].as_u64();
    for _ in 0..rows.len() {
        let Some(above) = parent.and_then(|index| {
            rows.iter()
                .find(|row| row["element_index"].as_u64() == Some(index))
        }) else {
            break;
        };
        let clips = above["role"]
            .as_str()
            .is_some_and(|role| CLIPS.contains(&role));
        if clips && !holds(rect(&above["frame"], "w", "h")) {
            return false;
        }
        parent = above["parent_index"].as_u64();
    }
    true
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

/// How HyperNeo sends a coordinate click without pointer events, which raise a background window.
#[derive(Debug, PartialEq)]
pub(super) enum Aim {
    Press(String),
    CheckOnly(String),
    Focus,
    Raises,
    Ambiguous,
    MenuOpen,
}

/// While a native menu is open (a web page's own role=menu is page content), a click may only press an item of that menu: the page behind it is not
/// what the click was aimed at, and any other point is refused.
fn under_menu(elements: &[Value], point: (f64, f64)) -> Option<Aim> {
    let open = |row: &Value| {
        row["role"] == "AXMenu"
            && row["in_web_content"] != true
            && row["frame"]["w"].as_f64().is_some_and(|w| w > 0.0)
    };
    if !elements.iter().any(open) {
        return None;
    }
    let in_menu = |row: &Value| {
        let mut parent = row["parent_index"].as_u64();
        for _ in 0..elements.len() {
            let Some(above) = parent.and_then(|index| {
                elements
                    .iter()
                    .find(|row| row["element_index"].as_u64() == Some(index))
            }) else {
                return false;
            };
            if open(above) {
                return true;
            }
            parent = above["parent_index"].as_u64();
        }
        false
    };
    let item = elements
        .iter()
        .filter(|row| row["role"] == "AXMenuItem" && distance(point, &row["frame"]) == Some(0.0))
        .filter(|row| in_menu(row))
        .collect::<Vec<_>>();
    match item.as_slice() {
        [row] => Some(row["element_token"].as_str().map_or(Aim::MenuOpen, |token| {
            Aim::Press(token.to_owned())
        })),
        _ => Some(Aim::MenuOpen),
    }
}

/// A click on or just beside a control presses it by token, and a click inside a text field
/// focuses it; the smallest control or field under the point decides, whatever order the driver
/// lists them in. Two differently labelled controls of that size under the point are ambiguous:
/// nothing is pressed, since either could be a hidden list behind the visible one. A click elsewhere, on a
/// slider, or after the window moved since the worker's screenshot keeps its pointer events.
/// In a web window a near miss counts only page controls, not the browser's chrome, and a
/// click on a chrome button that lists no press raises the window however it is sent.
pub(super) fn choose(read: &Value, frame: Frame, pixel: (f64, f64), options: &Options) -> Option<Aim> {
    let now = bounds(&read["structuredContent"])?;
    if now
        .iter()
        .zip(&frame)
        .any(|(now, then)| (now - then).abs() > 0.5)
    {
        return None;
    }
    let point = point(frame, pixel);
    let elements = read["structuredContent"]["elements"].as_array()?;
    if let Some(aim) = under_menu(elements, point) {
        return Some(aim);
    }
    let web = elements
        .iter()
        .any(|element| element["in_web_content"] == true);
    let mut on: Option<(f64, &Value)> = None;
    let mut rival = false;
    let mut best: Option<(f64, &str)> = None;
    for element in elements {
        let role = element["role"].as_str().unwrap_or_default();
        let Some(away) = distance(point, &element["frame"]) else {
            continue;
        };
        let clickable = CLICKABLE.contains(&role);
        if away == 0.0 && (clickable || INPUTS.contains(&role)) {
            let frame = &element["frame"];
            let area =
                frame["w"].as_f64().unwrap_or_default() * frame["h"].as_f64().unwrap_or_default();
            if let Some((smallest, held)) = on {
                if area < smallest {
                    rival = false;
                } else if area == smallest && held["label"] != element["label"] {
                    rival = true;
                }
            }
            if on.is_none_or(|(smallest, _)| area <= smallest) {
                on = Some((area, element));
            }
            continue;
        }
        let Some(token) = element["element_token"].as_str() else {
            continue;
        };
        let window_button = element["depth"].as_u64().is_some_and(|depth| depth <= 1)
            && element["label"].as_str().is_none_or(str::is_empty);
        if options.nearby
            && clickable
            && !window_button
            && (!web || element["in_web_content"] == true)
            && away <= REACH
            && best.is_none_or(|(closest, _)| away < closest)
        {
            best = Some((away, token));
        }
    }
    if rival {
        return Some(Aim::Ambiguous);
    }
    let Some((_, on)) = on else {
        return best.map(|(_, token)| Aim::Press(token.to_owned()));
    };
    let role = on["role"].as_str().unwrap_or_default();
    let pressable = on["actions"]
        .as_array()
        .is_some_and(|actions| actions.iter().any(|action| action == "AXPress"));
    match on["element_token"].as_str() {
        _ if CLICKABLE.contains(&role) && web && on["in_web_content"] != true && !pressable => {
            Some(Aim::Raises)
        }
        Some(token) if CLICKABLE.contains(&role) && !options.token => Some(Aim::CheckOnly(token.to_owned())),
        Some(token) if CLICKABLE.contains(&role) => Some(Aim::Press(token.to_owned())),
        _ if role != "AXSlider" && INPUTS.contains(&role) => Some(Aim::Focus),
        _ => None,
    }
}

/// The click, pressing a token in HyperNeo's session or focusing the field at the point.
/// A click in a field that names its own action or another button keeps its pointer events.
pub(super) fn aimed(arguments: &Value, aim: Aim) -> Value {
    let mut aimed = arguments.clone();
    if let Some(fields) = aimed.as_object_mut() {
        match aim {
            Aim::Press(token) => {
                fields.remove("x");
                fields.remove("y");
                fields.insert("element_token".into(), json!(token));
                fields.insert("session".into(), json!(SESSION));
            }
            Aim::Focus
                if arguments["action"].is_null()
                    && arguments["button"]
                        .as_str()
                        .is_none_or(|button| button == "left") =>
            {
                fields.insert("action".into(), json!("focus"));
            }
            Aim::CheckOnly(_) | Aim::Focus | Aim::Raises | Aim::Ambiguous | Aim::MenuOpen => {}
        }
    }
    aimed
}

/// A refused background click on a browser button without a press, which the host sends in the
/// foreground only while nobody is at the Mac.
pub(super) fn raises() -> Value {
    json!({"isError": true,
        "content": [{"type": "text", "text": "This browser button has no accessibility press, \
            and any click on it brings the browser in front of the person's window."}],
        "structuredContent": {"effect": "refused",
            "escalation": {"target": "foreground", "reason": "press_would_raise_window"}}})
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Frame = [0.0, 0.0, 1000.0, 1000.0, 1.0, 1.0];

    fn choose(read: &Value, frame: Frame, pixel: (f64, f64)) -> Option<Aim> {
        super::choose(read, frame, pixel, &Options { token: true, nearby: true })
    }

    fn read_with(elements: Value) -> Value {
        json!({"structuredContent": {"elements": elements, "screenshot_frame_valid": true,
            "window_bounds": {"x": 0, "y": 0, "width": 1000, "height": 1000}}})
    }

    fn element(role: &str, token: &str, x: f64, y: f64, w: f64, h: f64) -> Value {
        json!({"role": role, "element_token": token, "frame": {"x": x, "y": y, "w": w, "h": h}})
    }

    fn pressable(mut element: Value) -> Value {
        element["actions"] = json!(["AXPress"]);
        element
    }

    fn press(token: &str) -> Aim {
        Aim::Press(token.to_owned())
    }

    #[test]
    fn a_click_on_safari_controls_or_fields_sends_no_pointer_events() {
        let mut link = element("AXLink", "s1:3", 100.0, 300.0, 120.0, 20.0);
        link["in_web_content"] = json!(true);
        let mut slider = element("AXSlider", "s1:6", 100.0, 500.0, 200.0, 20.0);
        slider["in_web_content"] = json!(true);
        let read = read_with(json!([
            element("AXTextField", "s1:1", 300.0, 10.0, 400.0, 30.0),
            pressable(element("AXButton", "s1:2", 720.0, 10.0, 30.0, 30.0)),
            link,
            pressable(element("AXButton", "s1:5", 770.0, 405.0, 20.0, 20.0)),
            element("AXSearchField", "s1:4", 600.0, 400.0, 200.0, 30.0),
            slider,
        ]));
        assert_eq!(choose(&read, SCREEN, (735.0, 25.0)), Some(press("s1:2")));
        assert_eq!(choose(&read, SCREEN, (150.0, 310.0)), Some(press("s1:3")));
        assert_eq!(choose(&read, SCREEN, (500.0, 25.0)), Some(Aim::Focus));
        assert_eq!(choose(&read, SCREEN, (780.0, 415.0)), Some(press("s1:5")));
        assert_eq!(choose(&read, SCREEN, (650.0, 415.0)), Some(Aim::Focus));
        assert_eq!(choose(&read, SCREEN, (150.0, 510.0)), None);
        let click = json!({"pid": 42, "window_id": 7, "x": 500, "y": 25});
        assert_eq!(
            aimed(&click, Aim::Focus),
            json!({"pid": 42, "window_id": 7, "x": 500, "y": 25, "action": "focus"})
        );
        let right = json!({"pid": 42, "window_id": 7, "x": 500, "y": 25, "button": "right"});
        assert_eq!(aimed(&right, Aim::Focus), right);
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
        assert_eq!(choose(&read, frame, (400.0, 230.0)), Some(press("s1:4")));
        assert_eq!(choose(&read, frame, (400.0, 280.0)), None);
        assert_eq!(choose(&read, frame, (400.0, 100.0)), None);
        let click = json!({"pid": 42, "window_id": 7, "x": 400, "y": 230});
        assert_eq!(target(&click), Some((7, 400.0, 230.0)));
        assert_eq!(
            aimed(&click, press("s1:4")),
            json!({"pid": 42, "window_id": 7, "element_token": "s1:4", "session": SESSION})
        );
    }

    #[test]
    fn a_click_while_a_menu_is_open_never_reaches_the_page_behind_it() {
        let mut logo = element("AXLink", "s1:2", 150.0, 100.0, 80.0, 60.0);
        logo["in_web_content"] = json!(true);
        logo["element_index"] = json!(2);
        let mut menu = element("AXMenu", "s1:3", 300.0, 200.0, 100.0, 80.0);
        menu["element_index"] = json!(3);
        let mut item = element("AXMenuItem", "s1:4", 300.0, 200.0, 100.0, 20.0);
        item["element_index"] = json!(4);
        item["parent_index"] = json!(3);
        let read = read_with(json!([logo, menu, item]));
        assert_eq!(choose(&read, SCREEN, (184.0, 135.0)), Some(Aim::MenuOpen));
        assert_eq!(choose(&read, SCREEN, (350.0, 250.0)), Some(Aim::MenuOpen));
        assert_eq!(choose(&read, SCREEN, (350.0, 210.0)), Some(press("s1:4")));
        let closed = read_with(json!([read["structuredContent"]["elements"][0].clone()]));
        assert_eq!(choose(&closed, SCREEN, (184.0, 135.0)), Some(press("s1:2")));
    }

    #[test]
    fn a_menu_inside_the_page_keeps_its_buttons_clickable() {
        let mut menu = element("AXMenu", "s1:1", 300.0, 200.0, 200.0, 80.0);
        menu["in_web_content"] = json!(true);
        menu["element_index"] = json!(1);
        let mut branch = element("AXButton", "s1:2", 310.0, 210.0, 100.0, 20.0);
        branch["in_web_content"] = json!(true);
        branch["parent_index"] = json!(1);
        let read = read_with(json!([menu, branch]));
        assert_eq!(choose(&read, SCREEN, (350.0, 220.0)), Some(press("s1:2")));
    }

    #[test]
    fn a_window_that_moved_since_the_screenshot_is_not_aimed() {
        let mut read = read_with(json!([element(
            "AXButton", "s1:1", 200.0, 130.0, 200.0, 30.0
        )]));
        assert_eq!(choose(&read, SCREEN, (300.0, 165.0)), Some(press("s1:1")));
        read["structuredContent"]["window_bounds"]["x"] = json!(40);
        assert_eq!(choose(&read, SCREEN, (300.0, 165.0)), None);
        read["structuredContent"]["screenshot_frame_valid"] = json!(false);
        assert_eq!(choose(&read, SCREEN, (300.0, 165.0)), None);
    }

    #[test]
    fn a_click_beside_browser_chrome_is_left_alone() {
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
        assert_eq!(choose(&read, SCREEN, (395.0, 215.0)), Some(Aim::Focus));
        assert_eq!(choose(&read, SCREEN, (705.0, 25.0)), None);
        assert_eq!(choose(&read, SCREEN, (450.0, 240.0)), Some(press("s1:5")));
    }

    #[test]
    fn a_click_beside_a_window_button_is_left_alone() {
        let mut close = element("AXButton", "s1:1", 10.0, 10.0, 14.0, 14.0);
        close["depth"] = json!(1);
        let mut save = element("AXButton", "s1:2", 10.0, 60.0, 60.0, 24.0);
        save["depth"] = json!(1);
        save["label"] = json!("Save");
        let read = read_with(json!([close, save]));
        assert_eq!(choose(&read, SCREEN, (30.0, 17.0)), None);
        assert_eq!(choose(&read, SCREEN, (80.0, 70.0)), Some(press("s1:2")));
    }

    #[test]
    fn a_click_on_a_browser_button_without_a_press_is_not_sent_in_the_background() {
        let back = pressable(element("AXButton", "s1:1", 100.0, 10.0, 30.0, 30.0));
        let mut extension = element("AXButton", "s1:2", 140.0, 10.0, 30.0, 30.0);
        extension["custom_actions"] = json!([{"name": "Remove from toolbar", "raw": "x"}]);
        let mut link = element("AXLink", "s1:3", 100.0, 300.0, 120.0, 20.0);
        link["in_web_content"] = json!(true);
        let read = read_with(json!([back, extension, link]));
        assert_eq!(choose(&read, SCREEN, (115.0, 25.0)), Some(press("s1:1")));
        assert_eq!(choose(&read, SCREEN, (155.0, 25.0)), Some(Aim::Raises));
        assert_eq!(choose(&read, SCREEN, (150.0, 310.0)), Some(press("s1:3")));
    }

    #[test]
    fn a_click_under_another_apps_window_is_covered() {
        let listing = |cover_x: f64, cover_z: Value| {
            json!({"structuredContent": {"windows": [
                {"window_id": 9, "pid": 1, "z_index": cover_z, "is_on_screen": true,
                 "bounds": {"x": cover_x, "y": 0, "width": 300, "height": 200}},
                {"window_id": 7, "pid": 42, "z_index": 9, "is_on_screen": true,
                 "bounds": {"x": 0, "y": 0, "width": 1000, "height": 1000}}]}})
        };
        let uncovered = |listing: &Value, window, frame, pixels: &[(f64, f64)]| {
            clearance(listing, window, frame, pixels) == Clearance::Clear
        };
        let at = [(471.0, 59.0)];
        assert!(!uncovered(&listing(400.0, json!(12)), 7, SCREEN, &at));
        assert!(!uncovered(&listing(400.0, Value::Null), 7, SCREEN, &at));
        assert!(uncovered(&listing(400.0, json!(3)), 7, SCREEN, &at));
        assert!(uncovered(&listing(500.0, json!(12)), 7, SCREEN, &at));
        assert!(!uncovered(&listing(500.0, json!(12)), 8, SCREEN, &at));
        assert!(!uncovered(&json!({}), 7, SCREEN, &at));
        let mut popup = listing(400.0, json!(12));
        popup["structuredContent"]["windows"][0]["pid"] = json!(42);
        assert!(!uncovered(&popup, 7, SCREEN, &at));
        let mut moved = listing(500.0, json!(12));
        moved["structuredContent"]["windows"][1]["bounds"]["x"] = json!(40);
        assert!(!uncovered(&moved, 7, SCREEN, &at));
        let drag = json!({"window_id": 7, "from_x": 100, "from_y": 500, "to_x": 471, "to_y": 59});
        let (Some(window), pixels) = landing("drag", &drag).unwrap() else {
            panic!("a drag names its window");
        };
        assert!(!uncovered(
            &listing(400.0, json!(12)),
            window,
            SCREEN,
            &pixels
        ));
        assert!(uncovered(
            &listing(500.0, json!(12)),
            window,
            SCREEN,
            &pixels
        ));
        assert_eq!(landing("scroll", &drag), None);
        assert_eq!(
            landing("click", &json!({"x": 471, "y": 59})),
            Some((None, vec![(471.0, 59.0)]))
        );
        assert_eq!(
            landing(
                "click",
                &json!({"x": 471, "y": 59, "element_token": "s1:1"})
            ),
            None
        );
        let mut partial = listing(500.0, json!(12));
        partial["structuredContent"]["windows"][0]
            .as_object_mut()
            .unwrap()
            .remove("is_on_screen");
        partial["structuredContent"]["windows"][0]["bounds"] = json!({});
        assert!(!uncovered(&partial, 7, SCREEN, &at));
        partial["structuredContent"]["windows"][0]["is_on_screen"] = json!(false);
        assert!(uncovered(&partial, 7, SCREEN, &at));
    }

    #[test]
    fn only_a_window_covered_all_over_is_hidden() {
        let listing = |covers: Value| {
            let mut windows = vec![json!({"window_id": 7, "pid": 42, "layer": 0, "z_index": 9,
                "is_on_screen": true, "bounds": {"x": 100, "y": 50, "width": 800, "height": 600}})];
            windows.extend(covers.as_array().unwrap().iter().cloned());
            json!({"structuredContent": {"windows": windows}})
        };
        let cover = |pid: u64, x: f64, y: f64, w: f64, h: f64| {
            json!({"window_id": 100 + pid, "pid": pid, "layer": 0, "z_index": 12,
                "is_on_screen": true, "bounds": {"x": x, "y": y, "width": w, "height": h}})
        };
        assert!(hidden(
            &listing(json!([cover(1, 0.0, 0.0, 1000.0, 700.0)])),
            7
        ));
        assert!(hidden(
            &listing(json!([
                cover(1, 0.0, 0.0, 500.0, 700.0),
                cover(2, 500.0, 0.0, 500.0, 700.0)
            ])),
            7
        ));
        assert!(!hidden(
            &listing(json!([cover(1, 0.0, 0.0, 500.0, 700.0)])),
            7
        ));
        assert!(hidden(
            &listing(json!([cover(42, 0.0, 0.0, 1000.0, 700.0)])),
            7
        ));
        assert!(!hidden(
            &listing(json!([cover(42, 0.0, 0.0, 500.0, 700.0)])),
            7
        ));
        assert!(hidden(
            &listing(json!([
                cover(42, 0.0, 0.0, 500.0, 700.0),
                cover(1, 500.0, 0.0, 500.0, 700.0)
            ])),
            7
        ));
        let mut duplicate = cover(42, 0.0, 0.0, 1000.0, 700.0);
        duplicate["window_id"] = json!(7);
        assert!(!hidden(&listing(json!([duplicate])), 7));
        assert!(!hidden(
            &listing(json!([cover(1, 0.0, 0.0, 1000.0, 700.0)])),
            8
        ));
        assert!(!hidden(&json!({}), 7));
        for (key, value) in [
            ("z_index", json!(3)),
            ("z_index", Value::Null),
            ("layer", json!(25)),
            ("is_on_screen", json!(false)),
            ("bounds", json!({})),
        ] {
            let mut below = cover(1, 0.0, 0.0, 1000.0, 700.0);
            below[key] = value;
            assert!(!hidden(&listing(json!([below])), 7), "{key}");
        }
    }

    #[test]
    fn a_window_on_another_space_is_hidden() {
        let listing = |on_current_space: Value| {
            json!({"structuredContent": {"windows": [{"window_id": 7, "pid": 42, "layer": 0,
                "z_index": 9, "is_on_screen": false, "on_current_space": on_current_space,
                "bounds": {"x": 100, "y": 50, "width": 800, "height": 600}}]}})
        };
        assert!(hidden(&listing(json!(false)), 7));
        assert!(!hidden(&listing(json!(true)), 7));
        assert!(!hidden(&listing(Value::Null), 7));
        assert!(!hidden(&listing(json!(false)), 8));
    }

    #[test]
    fn a_click_over_two_different_controls_presses_neither() {
        let row = |token: &str, label: &str| {
            let mut row = pressable(element("AXButton", token, 100.0, 100.0, 200.0, 30.0));
            row["label"] = json!(label);
            row
        };
        let read = read_with(json!([
            row("s1:1", "Visa 3229"),
            row("s1:2", "Store Card 2770"),
        ]));
        assert_eq!(choose(&read, SCREEN, (200.0, 115.0)), Some(Aim::Ambiguous));
        let same = read_with(json!([row("s1:1", "Visa 3229"), row("s1:2", "Visa 3229"),]));
        assert_eq!(choose(&same, SCREEN, (200.0, 115.0)), Some(press("s1:2")));
    }

    #[test]
    fn a_row_clipped_by_its_popup_or_the_window_is_not_visible() {
        let row = |index: u64, role: &str, parent: Option<u64>, y: f64, h: f64| {
            let mut row = element(role, &format!("s1:{index}"), 100.0, y, 200.0, h);
            row["element_index"] = json!(index);
            if let Some(parent) = parent {
                row["parent_index"] = json!(parent);
            }
            row
        };
        let read = read_with(json!([
            row(0, "AXWebArea", None, 0.0, 1000.0),
            row(1, "AXGroup", Some(0), 100.0, 60.0),
            row(2, "AXWebArea", Some(1), 100.0, 60.0),
            row(3, "AXButton", Some(2), 110.0, 30.0),
            row(4, "AXButton", Some(2), 170.0, 30.0),
            row(5, "AXButton", Some(1), 170.0, 30.0),
            row(6, "AXButton", Some(0), 990.0, 30.0),
            row(7, "AXButton", Some(9), 170.0, 30.0),
        ]));
        let rows = read["structuredContent"]["elements"].as_array().unwrap();
        let seen: Vec<bool> = rows.iter().map(|row| visible(&read, row)).collect();
        assert_eq!(seen, [true, true, true, true, false, true, false, true]);
        let mut unframed = rows[4].clone();
        unframed.as_object_mut().unwrap().remove("frame");
        assert!(visible(&read, &unframed));
        let mut open = read.clone();
        open["structuredContent"]["elements"][2]["frame"] = json!({});
        assert!(visible(&open, &rows[4]));
        open["structuredContent"]["window_bounds"]["height"] = json!(1200);
        open["structuredContent"]["elements"][0]["frame"]["h"] = json!(1200);
        assert!(visible(&open, &rows[6]));
    }

    #[test]
    fn a_click_by_token_is_left_alone() {
        let read = read_with(json!([
            element("AXRadioButton", "s1:1", 10.0, 10.0, 16.0, 16.0),
            element("AXRadioButton", "s1:2", 10.0, 40.0, 16.0, 16.0),
        ]));
        assert_eq!(choose(&read, SCREEN, (12.0, 12.0)), Some(press("s1:1")));
        assert_eq!(choose(&read, SCREEN, (-5.0, 45.0)), Some(press("s1:2")));
        assert_eq!(
            target(&json!({"window_id": 7, "x": 1, "y": 1, "element_token": "s1:2"})),
            None
        );
    }
}
