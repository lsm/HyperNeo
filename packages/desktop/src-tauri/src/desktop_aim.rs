use serde_json::{json, Value};

/// The driver session HyperNeo reads controls in, so the worker's own element tokens stay valid.
pub(super) const SESSION: &str = "hyperneo-aim";
/// The driver session of a zoom, so the worker's later clicks still count pixels of its own
/// screenshot.
const ZOOM: &str = "hyperneo-zoom";
/// Include nearby payment controls in approval checks without redirecting input.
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

/// A screenshot's width and height as shown, then those of the whole window it was scaled from.
pub(super) type Shot = [f64; 4];

pub(super) fn shot(body: &Value) -> Option<Shot> {
    let structured = &body["structuredContent"];
    let side = |key: &str| structured[key].as_f64().filter(|side| *side > 0.0);
    let (width, height) = (side("screenshot_width")?, side("screenshot_height")?);
    Some([
        width,
        height,
        side("screenshot_original_width").unwrap_or(width),
        side("screenshot_original_height").unwrap_or(height),
    ])
}

/// What the driver calls a worker's action: it has one click tool for every button and count, and
/// a window read that crops its screenshot for a zoom. `None` for a zoom outside the screenshot.
pub(super) fn driver_call<'a>(
    tool: &'a str,
    arguments: &Value,
    shot: Option<Shot>,
) -> Option<(&'a str, Value)> {
    let mut args = arguments.clone();
    match tool {
        "double_click" => args["count"] = json!(2),
        "right_click" => args["button"] = json!("right"),
        "zoom" => return Some(("get_window_state", zoomed(arguments, shot?)?)),
        _ => return Some((tool, args)),
    }
    Some(("click", args))
}

/// A zoom's picture alone: the rest describes a window read, whose pixels are not the worker's.
pub(super) fn picture(body: &Value) -> Value {
    let images = body["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "image");
    json!({"content": images.collect::<Vec<_>>()})
}

/// The corners with a fifth of their distance around them.
fn zoomed(arguments: &Value, shot: Shot) -> Option<Value> {
    let span = |from: &str, to: &str, shown: f64, whole: f64| {
        let (a, b) = (arguments[from].as_f64()?, arguments[to].as_f64()?);
        let margin = (b - a).abs() * 0.2;
        let start = (a.min(b) - margin).max(0.0);
        let end = (a.max(b) + margin).min(shown);
        let scale = whole / shown;
        (start < end).then(|| ((start * scale).floor(), (end * scale).floor()))
    };
    let (left, right) = span("x1", "x2", shot[0], shot[2])?;
    let (top, bottom) = span("y1", "y2", shot[1], shot[3])?;
    Some(json!({"pid": arguments["pid"], "window_id": arguments["window_id"], "session": ZOOM,
        "include_accessibility_tree": false, "max_image_dimension": 1000,
        "region": {"x": left, "y": top,
            "width": (right - left).max(1.0), "height": (bottom - top).max(1.0)}}))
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
            && !own_menu(other, target)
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

pub(super) fn pressable(row: &Value) -> bool {
    row["actions"]
        .as_array()
        .is_some_and(|actions| actions.iter().any(|action| action == "AXPress"))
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
    Menu(String),
    Direct(String),
    CheckOnly(Vec<String>),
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
            Aim::Menu(token.to_owned())
        })),
        _ => Some(Aim::MenuOpen),
    }
}

/// A direct control hit must use the identity we check. Nearby controls
/// contribute to approval checks but never become the destination.
pub(super) fn choose(read: &Value, frame: Frame, pixel: (f64, f64)) -> Option<Aim> {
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
    let mut rivals: Vec<&str> = Vec::new();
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
                    rivals.clear();
                } else if area == smallest && held["label"] != element["label"] {
                    rivals.extend(
                        [held, element].map(|row| row["element_token"].as_str().unwrap_or_default()),
                    );
                }
            }
            if on.is_none_or(|(smallest, _)| area <= smallest) {
                on = Some((area, element));
            }
            continue;
        }
        let window_button = element["depth"].as_u64().is_some_and(|depth| depth <= 1)
            && element["label"].as_str().is_none_or(str::is_empty);
        if clickable
            && !window_button
            && (!web || element["in_web_content"] == true)
            && away <= REACH
            && best.is_none_or(|(closest, _)| away < closest)
        {
            best = Some((away, element["element_token"].as_str().unwrap_or_default()));
        }
    }
    let check_only = |tokens: Vec<&str>| {
        Aim::CheckOnly(tokens.into_iter().filter(|token| !token.is_empty()).map(str::to_owned).collect())
    };
    if !rivals.is_empty() {
        return Some(check_only(rivals));
    }
    let Some((_, on)) = on else {
        return best.map(|(_, token)| check_only(vec![token]));
    };
    let role = on["role"].as_str().unwrap_or_default();
    match on["element_token"].as_str() {
        _ if CLICKABLE.contains(&role) && web && on["in_web_content"] != true && !pressable(on) => None,
        Some(token) if CLICKABLE.contains(&role) && !token.is_empty() => Some(Aim::Direct(token.to_owned())),
        _ => None,
    }
}

pub(super) fn bound_press(arguments: &Value, token: String) -> Value {
    let mut args = arguments.clone();
    if let Some(fields) = args.as_object_mut() {
        fields.remove("x");
        fields.remove("y");
        fields.insert("element_token".into(), json!(token));
        fields.insert("session".into(), json!(SESSION));
    }
    args
}

/// An untitled window of the same app, such as an autofill menu. A modal panel is not one.
fn own_menu(other: &Value, target: &Value) -> bool {
    !target["pid"].is_null()
        && other["pid"] == target["pid"]
        && other["layer"] != 8
        && other["title"].as_str().is_some_and(str::is_empty)
}

/// Whether an untitled window of the same app, such as an autofill menu, lies over `window`.
pub(super) fn menu_open(listing: &Value, window: u64) -> bool {
    let Some(windows) = listing["structuredContent"]["windows"].as_array() else {
        return false;
    };
    let Some(target) = windows
        .iter()
        .find(|listed| listed["window_id"].as_u64() == Some(window))
    else {
        return false;
    };
    let edge = |listed: &Value, start: &str, size: &str| {
        let start = listed["bounds"][start].as_f64()?;
        Some((start, start + listed["bounds"][size].as_f64()?))
    };
    let meets = |other: &Value, start: &str, size: &str| {
        edge(other, start, size)
            .zip(edge(target, start, size))
            .is_some_and(|(a, b)| a.0 < b.1 && b.0 < a.1)
    };
    windows.iter().any(|other| {
        other["window_id"] != target["window_id"]
            && other["pid"] == target["pid"]
            && other["is_on_screen"] == true
            && other["title"].as_str().is_none_or(str::is_empty)
            && other["z_index"].as_i64() > target["z_index"].as_i64()
            && meets(other, "x", "width")
            && meets(other, "y", "height")
    })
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

    fn with_press(mut element: Value) -> Value {
        element["actions"] = json!(["AXPress"]);
        element
    }

    fn direct(token: &str) -> Aim {
        Aim::Direct(token.to_owned())
    }

    #[test]
    fn the_driver_gets_one_click_tool_and_a_cropped_read() {
        let at = json!({"pid": 1, "window_id": 7, "x": 10, "y": 20});
        let clicks = |tool: &str| {
            let (name, args) = driver_call(tool, &at, None).unwrap();
            (name.to_owned(), args["count"].clone(), args["button"].clone(), args["x"].clone())
        };
        assert_eq!(clicks("click"), ("click".into(), Value::Null, Value::Null, json!(10)));
        assert_eq!(clicks("double_click"), ("click".into(), json!(2), Value::Null, json!(10)));
        assert_eq!(clicks("right_click"), ("click".into(), Value::Null, json!("right"), json!(10)));

        let body = json!({"structuredContent": {"screenshot_width": 800, "screenshot_height": 600,
            "screenshot_original_width": 1600, "screenshot_original_height": 1200}});
        let corners = |x1, y1, x2, y2| {
            let args = json!({"pid": 1, "window_id": 7, "session": "w", "x1": x1, "y1": y1, "x2": x2, "y2": y2});
            driver_call("zoom", &args, shot(&body)).map(|(name, args)| (name.to_owned(), args))
        };
        let (name, args) = corners(100, 100, 200, 150).unwrap();
        assert_eq!((name.as_str(), &args["session"]), ("get_window_state", &json!("hyperneo-zoom")));
        assert_eq!(args["region"], json!({"x": 160.0, "y": 180.0, "width": 280.0, "height": 140.0}));
        let (_, edge) = corners(700, 500, 800, 600).unwrap();
        assert_eq!(edge["region"], json!({"x": 1360.0, "y": 960.0, "width": 240.0, "height": 240.0}));
        assert!(corners(900, 0, 950, 50).is_none());
        assert!(driver_call("zoom", &json!({"x1": 0, "y1": 0, "x2": 9, "y2": 9}), None).is_none());
    }

    #[test]
    fn a_button_without_an_identity_is_clicked_at_the_point() {
        let mut button = element("AXButton", "s1:1", 100.0, 100.0, 200.0, 30.0);
        button["element_token"] = Value::Null;
        assert_eq!(choose(&read_with(json!([button])), SCREEN, (200.0, 115.0)), None);
    }

    fn check(token: &str) -> Aim {
        Aim::CheckOnly(vec![token.to_owned()])
    }

    #[test]
    fn fields_do_not_redirect_clicks() {
        let mut link = element("AXLink", "s1:3", 100.0, 300.0, 120.0, 20.0);
        link["in_web_content"] = json!(true);
        let mut slider = element("AXSlider", "s1:6", 100.0, 500.0, 200.0, 20.0);
        slider["in_web_content"] = json!(true);
        let read = read_with(json!([
            element("AXTextField", "s1:1", 300.0, 10.0, 400.0, 30.0),
            with_press(element("AXButton", "s1:2", 720.0, 10.0, 30.0, 30.0)),
            link,
            with_press(element("AXButton", "s1:5", 770.0, 405.0, 20.0, 20.0)),
            element("AXSearchField", "s1:4", 600.0, 400.0, 200.0, 30.0),
            slider,
        ]));
        assert_eq!(choose(&read, SCREEN, (735.0, 25.0)), Some(direct("s1:2")));
        assert_eq!(choose(&read, SCREEN, (150.0, 310.0)), Some(direct("s1:3")));
        assert_eq!(choose(&read, SCREEN, (500.0, 25.0)), None);
        assert_eq!(choose(&read, SCREEN, (780.0, 415.0)), Some(direct("s1:5")));
        assert_eq!(choose(&read, SCREEN, (650.0, 415.0)), None);
        assert_eq!(choose(&read, SCREEN, (150.0, 510.0)), None);
    }

    #[test]
    fn a_click_beside_a_button_checks_its_label() {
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
        assert_eq!(choose(&read, frame, (400.0, 230.0)), Some(check("s1:4")));
        assert_eq!(choose(&read, frame, (400.0, 280.0)), None);
        assert_eq!(choose(&read, frame, (400.0, 100.0)), None);
        let click = json!({"pid": 42, "window_id": 7, "x": 400, "y": 230});
        assert_eq!(target(&click), Some((7, 400.0, 230.0)));
        assert_eq!(
            bound_press(&click, "s1:4".into()),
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
        assert_eq!(choose(&read, SCREEN, (350.0, 210.0)), Some(Aim::Menu("s1:4".into())));
        let closed = read_with(json!([read["structuredContent"]["elements"][0].clone()]));
        assert_eq!(choose(&closed, SCREEN, (184.0, 135.0)), Some(direct("s1:2")));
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
        assert_eq!(choose(&read, SCREEN, (350.0, 220.0)), Some(direct("s1:2")));
    }

    #[test]
    fn a_window_that_moved_since_the_screenshot_is_not_aimed() {
        let mut read = read_with(json!([element(
            "AXButton", "s1:1", 200.0, 130.0, 200.0, 30.0
        )]));
        assert_eq!(choose(&read, SCREEN, (300.0, 165.0)), Some(check("s1:1")));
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
        assert_eq!(choose(&read, SCREEN, (395.0, 215.0)), None);
        assert_eq!(choose(&read, SCREEN, (705.0, 25.0)), None);
        assert_eq!(choose(&read, SCREEN, (450.0, 240.0)), Some(check("s1:5")));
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
        assert_eq!(choose(&read, SCREEN, (80.0, 70.0)), Some(check("s1:2")));
    }

    #[test]
    fn a_click_on_a_browser_button_without_a_press_goes_to_the_point() {
        let back = with_press(element("AXButton", "s1:1", 100.0, 10.0, 30.0, 30.0));
        let mut extension = element("AXButton", "s1:2", 140.0, 10.0, 30.0, 30.0);
        extension["custom_actions"] = json!([{"name": "Remove from toolbar", "raw": "x"}]);
        let mut link = element("AXLink", "s1:3", 100.0, 300.0, 120.0, 20.0);
        link["in_web_content"] = json!(true);
        let read = read_with(json!([back, extension, link]));
        assert_eq!(choose(&read, SCREEN, (115.0, 25.0)), Some(direct("s1:1")));
        assert_eq!(choose(&read, SCREEN, (155.0, 25.0)), None);
        assert_eq!(choose(&read, SCREEN, (150.0, 310.0)), Some(direct("s1:3")));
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
        popup["structuredContent"]["windows"][0]["title"] = json!("Preferences");
        assert!(!uncovered(&popup, 7, SCREEN, &at));
        popup["structuredContent"]["windows"][0]["title"] = json!("");
        assert!(uncovered(&popup, 7, SCREEN, &at));
        popup["structuredContent"]["windows"][0]["layer"] = json!(8);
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
    fn a_click_over_two_different_controls_checks_both() {
        let row = |token: &str, label: &str| {
            let mut row = with_press(element("AXButton", token, 100.0, 100.0, 200.0, 30.0));
            row["label"] = json!(label);
            row
        };
        let mut read = read_with(json!([
            row("s1:1", "Visa 3229"),
            row("s1:2", "Store Card 2770"),
        ]));
        assert_eq!(choose(&read, SCREEN, (200.0, 115.0)), Some(Aim::CheckOnly(vec!["s1:1".into(), "s1:2".into()])));
        read["structuredContent"]["elements"][0]["element_token"] = Value::Null;
        assert_eq!(choose(&read, SCREEN, (200.0, 115.0)), Some(check("s1:2")));
        let same = read_with(json!([row("s1:1", "Visa 3229"), row("s1:2", "Visa 3229"),]));
        assert_eq!(choose(&same, SCREEN, (200.0, 115.0)), Some(direct("s1:2")));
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
        assert_eq!(choose(&read, SCREEN, (12.0, 12.0)), Some(direct("s1:1")));
        assert_eq!(choose(&read, SCREEN, (-5.0, 45.0)), Some(check("s1:2")));
        assert_eq!(
            target(&json!({"window_id": 7, "x": 1, "y": 1, "element_token": "s1:2"})),
            None
        );
    }
}
