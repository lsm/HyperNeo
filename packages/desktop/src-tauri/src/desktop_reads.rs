use serde_json::{json, Value};

const SAFARI: &str = "com.apple.Safari";
/// Safari's chrome takes a share of the default 250-node walk, which cut off page controls.
const SAFARI_MAX_ELEMENTS: u64 = 600;
/// Toolbar controls a worker needs: the address field and Back.
const KEPT_TOOLBAR: [&str; 2] = ["id=WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD", "id=BackButton "];

/// Raises the element limit of a Safari window read that does not set one.
pub(super) fn widen(bundle: &Value, tool: &str, arguments: &mut Value) {
    if bundle == SAFARI && tool == "get_window_state" && arguments["max_elements"].is_null() {
        arguments["max_elements"] = json!(SAFARI_MAX_ELEMENTS);
    }
}

fn indent(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn row(line: &str) -> &str {
    let line = line.trim_start().trim_start_matches("- ");
    match line.strip_prefix('[') {
        Some(rest) => rest.split_once("] ").map_or(rest, |(_, row)| row),
        None => line,
    }
}

/// The menu bar, window buttons and Safari's own toolbar buttons. The tabs, Back, the
/// address field and extension buttons such as 1Password stay.
fn chrome(line: &str, parent: Option<&str>) -> bool {
    let row = row(line);
    ((row.starts_with("AXMenuBar ") || row == "AXMenuBar")
        && parent.is_none_or(|parent| {
            parent.starts_with("AXWindow") || parent.starts_with("AXApplication")
        }))
        || (parent.is_some_and(|parent| parent.starts_with("AXWindow"))
            && row.starts_with("AXButton ["))
        || (parent == Some("AXToolbar")
            && row.contains(" [id=")
            && !KEPT_TOOLBAR.iter().any(|kept| row.contains(kept)))
}

fn without_chrome(tree: &str) -> String {
    let mut parents: Vec<(usize, &str)> = Vec::new();
    let mut dropped: Option<usize> = None;
    let mut kept = Vec::new();
    for line in tree.split_inclusive('\n') {
        let depth = indent(line);
        let is_row = line.trim_start().starts_with("- ");
        if !is_row {
            dropped = None;
            parents.clear();
            kept.push(line);
            continue;
        }
        if dropped.is_some_and(|at| depth > at) {
            continue;
        }
        dropped = None;
        parents.retain(|(at, _)| *at < depth);
        if chrome(line, parents.last().map(|(_, parent)| *parent)) {
            dropped = Some(depth);
            continue;
        }
        parents.push((depth, row(line).trim_end()));
        kept.push(line);
    }
    kept.concat()
}

/// Removes Safari's chrome from a window read, so the page fills the read.
pub(super) fn trim(bundle: &Value, tool: &str, body: &mut Value) {
    if bundle != SAFARI || tool != "get_window_state" {
        return;
    }
    if let Some(tree) = body["structuredContent"]["tree_markdown"].as_str() {
        body["structuredContent"]["tree_markdown"] = json!(without_chrome(tree));
    }
    for block in body
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
    {
        if let Some(text) = block["text"].as_str() {
            block["text"] = json!(without_chrome(text));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const READ: &str = "window_id=7 pid=42 elements=12 snapshot_id=s00000004
element_token for row [N] = s00000004:N

- [0] AXWindow \"Repository access\" [actions=[raise]]
      - [1] AXWebArea (Repository access)
        - [2] AXRadioButton \"Only select repositories\" [actions=[press]]
        - [3] AXPopUpButton \"Select repositories\" [actions=[press]]
        - [13] AXMenuBar (Editor menu)
          - [14] AXMenuItem \"File\" [actions=[press]]
  - [4] AXToolbar
    - [5] AXButton (Go back) [id=BackButton help=\"Show the previous page\" actions=[press]]
    - [6] AXButton (1Password) [help=\"1Password\" custom_actions=[\"Remove from toolbar\"]]
    - [7] AXTextField = \"https://example.test/\" (smart search field) [id=WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD actions=[confirm]]
    - [8] AXButton (New Tab) [id=NewTabButton custom_actions=[\"Remove from toolbar\"]]
  - AXOpaqueProviderGroup (Tab bar, 2 tabs)
    - [9] AXRadioButton \"Other tab\" [id=TabBarTab?isActive=false actions=[press]]
  - [10] AXButton [actions=[press]]
- [11] AXMenuBar [actions=[cancel]]
  - [12] AXMenuBarItem \"Safari\" [actions=[cancel,press,pick]]

Invalidated snapshots s00000003: their element_tokens are stale.
";

    #[test]
    fn a_safari_read_keeps_the_page_address_field_and_extensions() {
        let mut body = json!({
            "content": [{"type": "text", "text": READ}],
            "structuredContent": {"tree_markdown": READ, "snapshot_id": "s00000004"},
        });
        trim(&json!(SAFARI), "get_window_state", &mut body);
        let text = body["content"][0]["text"].as_str().unwrap();
        assert_eq!(text, body["structuredContent"]["tree_markdown"]);
        for kept in [
            "[1] AXWebArea",
            "[2] AXRadioButton",
            "[3] AXPopUpButton",
            "[13] AXMenuBar (Editor menu)",
            "[14] AXMenuItem",
            "[4] AXToolbar",
            "[5] AXButton (Go back)",
            "[6] AXButton (1Password)",
            "[7] AXTextField",
            "Tab bar",
            "[9] AXRadioButton \"Other tab\"",
            "Invalidated snapshots",
        ] {
            assert!(text.contains(kept), "{kept} missing:\n{text}");
        }
        for gone in [
            "NewTabButton",
            "[10] AXButton",
            "[11] AXMenuBar",
            "AXMenuBarItem",
        ] {
            assert!(!text.contains(gone), "{gone} kept:\n{text}");
        }
    }

    #[test]
    fn a_real_safari_read_loses_only_its_chrome() {
        let read = include_str!("fixtures/safari-repository-access.md");
        let rows = |text: &str| -> Vec<u32> {
            text.lines()
                .filter_map(|line| line.trim_start().strip_prefix("- ["))
                .filter_map(|line| line.split_once(']')?.0.parse().ok())
                .collect()
        };
        let kept = rows(&without_chrome(read));
        let page: Vec<u32> = rows(read).into_iter().filter(|row| *row <= 133).collect();
        let tabs: Vec<u32> = (147..=157).collect();
        assert_eq!(kept, [page, vec![134, 137, 138, 141], tabs].concat());
        let trimmed = without_chrome(read);
        assert!(trimmed.contains("[129] AXRadioButton \"Only select repositories\""));
        assert!(trimmed.contains("[138] AXButton (1Password)"));
        assert!(
            trimmed.ends_with("retry with a larger max_elements or narrow with query / max_depth.")
        );
    }

    #[test]
    fn the_1password_popup_stays_readable() {
        let popup = "window_id=8 pid=42 elements=4 snapshot_id=s00000005

- [0] AXWindow \"1Password\" [actions=[raise]]
  - [1] AXPopover
    - [2] AXWebArea (1Password)
      - [3] AXButton \"Fill example-person\" [actions=[press]]
      - [4] AXButton [actions=[press]]
";
        let mut body = json!({"content": [{"type": "text", "text": popup}]});
        trim(&json!(SAFARI), "get_window_state", &mut body);
        assert_eq!(body["content"][0]["text"], popup);
    }

    #[test]
    fn other_reads_and_apps_are_unchanged() {
        let body = json!({"content": [{"type": "text", "text": READ}]});
        for (bundle, tool) in [(SAFARI, "click"), ("com.google.Chrome", "get_window_state")] {
            let mut copy = body.clone();
            trim(&json!(bundle), tool, &mut copy);
            assert_eq!(copy, body);
        }
        let mut arguments = json!({"pid": 42});
        widen(&json!(SAFARI), "get_window_state", &mut arguments);
        assert_eq!(arguments["max_elements"], SAFARI_MAX_ELEMENTS);
        let mut chosen = json!({"pid": 42, "max_elements": 50});
        widen(&json!(SAFARI), "get_window_state", &mut chosen);
        assert_eq!(chosen["max_elements"], 50);
    }
}
