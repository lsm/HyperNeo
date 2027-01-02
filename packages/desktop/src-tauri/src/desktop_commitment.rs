#![cfg_attr(not(test), allow(dead_code))]

use serde_json::{json, Value};

/// The effect a worker states for one input. Only a payment is held for the human;
/// the worker stops by itself for anything else its task does not cover.
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Effect {
    Continue,
    Payment,
    #[serde(other)]
    Other,
}

/// The card an input needs.
#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Card {
    Payment,
    /// A kind this host no longer asks for; it covers nothing.
    #[serde(other)]
    Other,
}

impl Card {
    /// The effect a card states through its kind.
    pub(super) fn effect(self) -> Effect {
        match self {
            Card::Other => Effect::Continue,
            Card::Payment => Effect::Payment,
        }
    }
}

/// One input, with the rows of the window read it acts on.
pub(super) enum Input<'a> {
    Press(&'a Value),
    Return {
        field: &'a Value,
        default: Option<&'a Value>,
    },
}

const PAYS: &str = "pay|buy|purchase";
const PAYS_ZH: &str = "支付|付款|购买|購買|下单|下單|转账|轉帳";
const PAYS_NOT_ZH: &str = "方式|记录|記錄|历史|歷史";
const PAY_PHRASES: &str = "place order|order now|transfer funds|transfer money|send money|send payment|\
    confirm payment|submit payment|complete payment|make payment|confirm order|submit order|complete order";
const FILLERS: &str = "a|an|the|my|your|this";
const FINISHES: &str = "confirm|submit|complete|确认|確認|提交|完成";
const CONTACTS: &str = "email|e-mail|phone|mobile|address|邮箱|郵箱|手机|手機|地址";
const FIELDS: &str = "AXTextField|AXTextArea|AXComboBox";
const CHOICES: &str = "AXRadioButton|AXCheckBox|AXPopUpButton";
const BUTTONS: &str = "AXButton|AXLink";
const CARD_FIELDS: &str =
    "card number|cardnumber|cc-number|cvc|cvv|expiration date|expiry|卡号|卡號";
const BRANDS: &str = "visa|mastercard|amex|american express|discover|unionpay|jcb|银联|銀聯";
const SAVED_MARKS: &str = "ending in|••|**|尾号|尾號";
const WALLETS: &str = "apple pay|google pay|paypal|shop pay|amazon pay|支付宝|支付寶|微信支付";
const DUE: &str =
    "amount due|due now|due today|balance due|to pay|应付|應付|实付|實付|合计|合計|总计|總計";
const MONEY: &str = "$|€|£|¥|￥|₹|usd|eur|gbp|cny|jpy|元";
const NUMBERS: &str = "invoice|order|receipt|reference|发票|發票|订单|訂單";
const NUMBER_MARKS: &str = "number|no.|no|id|编号|編號|号|號";
const PAYEES: &str = "paid to|pay to|payee|merchant|收款方|收款人|商户|商戶";

/// Every name the element shows; its title and description can differ.
fn names(row: &Value) -> Vec<String> {
    ["label", "title", "description"]
        .iter()
        .filter_map(|key| row[*key].as_str())
        .map(|text| text.trim().to_lowercase())
        .filter(|text| !text.is_empty())
        .collect()
}

pub(super) fn label(row: &Value) -> String {
    names(row).into_iter().next().unwrap_or_default()
}

fn text(row: &Value) -> String {
    [
        "label",
        "title",
        "description",
        "value",
        "placeholder",
        "automation_id",
    ]
    .iter()
    .filter_map(|key| row[*key].as_str())
    .collect::<Vec<_>>()
    .join(" ")
    .to_lowercase()
}

fn words(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect()
}

fn list(words: &'static str) -> impl Iterator<Item = &'static str> {
    words.split('|')
}

fn any(words: &'static str, text: &str) -> bool {
    list(words).any(|word| text.contains(word))
}

fn one_of(words: &'static str, text: &str) -> bool {
    list(words).any(|word| text == word)
}

fn has(row: &Value, roles: &'static str) -> bool {
    row["role"].as_str().is_some_and(|role| one_of(roles, role))
}

fn starts(label: &str, verbs: &'static str) -> bool {
    let mut letters = label.split(|c: char| !c.is_alphabetic());
    let first = letters.find(|word| !word.is_empty()).unwrap_or("");
    list(verbs).any(|verb| first == verb || (!verb.is_ascii() && label.starts_with(verb)))
}

/// Whether a control's own name pays. A link that names a payment only opens a page. A
/// page or window named after paying is what a click beside every control lands on.
fn pays(row: &Value, label: &str) -> bool {
    let mut words = words(label);
    words.retain(|word| !one_of(FILLERS, word));
    let phrase = words.join(" ");
    let named = words.iter().any(|word| one_of(PAYS, word))
        || list(PAY_PHRASES).any(|start| {
            phrase.starts_with(start)
                || (row["role"] == "AXCheckBox" && phrase.contains(&format!(" {start}")))
        })
        || (any(PAYS_ZH, label) && !any(PAYS_NOT_ZH, label));
    named && !has(row, "AXLink|AXWebArea|AXWindow")
}

fn rows(read: &Value) -> Vec<&Value> {
    let mut rows: Vec<&Value> = ["elements", "observations"]
        .iter()
        .filter_map(|key| read[*key].as_array())
        .flatten()
        .collect();
    rows.sort_by_key(|row| row["walk_order"].as_i64());
    rows
}

/// The page's rows without a browser's own controls; a window without web rows is all content.
fn content(read: &Value) -> Vec<&Value> {
    let mut rows = rows(read);
    if rows.iter().any(|row| row["in_web_content"] == true) {
        rows.retain(|row| row["in_web_content"] == true);
    }
    rows
}

/// A card field, a saved card to choose or a wallet button, in any frame; a mention in text does not count.
pub(super) fn payment_method_shown(read: &Value) -> bool {
    content(read).into_iter().any(|row| {
        let text = text(row);
        let digits = text.contains(|c: char| c.is_ascii_digit());
        let saved = any(BRANDS, &text) || (any(SAVED_MARKS, &text) && digits);
        (has(row, FIELDS) && any(CARD_FIELDS, &text))
            || (has(row, CHOICES) && saved)
            || ((has(row, CHOICES) || row["role"] == "AXButton") && any(WALLETS, &text))
    })
}

fn amount_due(read: &Value) -> bool {
    let rows = content(read);
    let money = |text: &str| text.contains(|c: char| c.is_ascii_digit()) && any(MONEY, text);
    rows.iter().enumerate().any(|(at, row)| {
        let text = text(row);
        (words(&text).contains(&"total") || any(DUE, &text))
            && rows[at..rows.len().min(at + 3)]
                .iter()
                .any(|row| money(&self::text(row)))
    })
}

/// A page whose own read shows a payment method or an amount due.
pub(super) fn payment_page(read: &Value) -> bool {
    payment_method_shown(read) || amount_due(read)
}

fn number(text: &str) -> Option<&str> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let len = text[start..].find(|c: char| !(c.is_ascii_digit() || c == '.' || c == ','));
    Some(text[start..start + len.unwrap_or(text.len() - start)].trim_end_matches(['.', ',']))
}

/// The amount beside a currency, after it or else before it, as `[amount, currency]`.
fn money(text: &str) -> Option<Value> {
    let (at, unit) = list(MONEY).find_map(|unit| Some((text.find(unit)?, unit)))?;
    let rest = text[at + unit.len()..].trim_start();
    let amount = number(rest).filter(|_| rest.starts_with(|c: char| c.is_ascii_digit()));
    let before = text[..at].trim_end();
    let tail = before.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ',').len();
    let amount = amount.or_else(|| number(&before[tail..]))?;
    Some(json!([amount, unit]))
}

/// The one amount found after rows the predicate picks, or none when there are none or several.
fn single(rows: &[&Value], pick: impl Fn(&str) -> bool) -> Option<Option<Value>> {
    let mut found: Vec<Value> = rows
        .iter()
        .enumerate()
        .filter(|(_, row)| pick(&text(row)))
        .filter_map(|(at, _)| rows[at..rows.len().min(at + 3)].iter().find_map(|row| money(&text(row))))
        .collect();
    found.sort_by_key(Value::to_string);
    found.dedup();
    (!found.is_empty()).then(|| (found.len() == 1).then(|| found.remove(0)))
}

fn after(text: &str, labels: &'static str) -> Option<String> {
    let at = list(labels).find_map(|label| text.find(label).map(|at| at + label.len()))?;
    Some(text[at..].trim_start_matches([' ', ':', '：', '#', '.']).to_owned())
}

/// What a payment card approved, read again from the window just before the press. An amount
/// due that is missing or ambiguous reads as `null`, so it never matches an approved one.
pub(super) fn payment_facts(read: &Value, target: &Value, address: Option<&str>) -> Value {
    let rows = content(read);
    let amount = single(&rows, |text| any(DUE, text)).unwrap_or_else(|| {
        money(&label(target))
            .or_else(|| single(&rows, |text| words(text).contains(&"total")).flatten())
    });
    let numbers: Vec<String> = rows
        .iter()
        .filter_map(|row| after(&text(row), NUMBERS))
        .filter_map(|rest| {
            let rest = list(NUMBER_MARKS).find_map(|mark| rest.strip_prefix(mark)).unwrap_or(&rest);
            let id = rest.trim_start_matches([' ', ':', '：', '#', '.']).split_whitespace().next()?;
            id.contains(|c: char| c.is_ascii_digit()).then(|| id.to_owned())
        })
        .collect();
    let payee: Vec<String> = rows
        .iter()
        .enumerate()
        .filter_map(|(at, row)| {
            let rest = after(&text(row), PAYEES)?;
            Some(if rest.is_empty() { rows.get(at + 1).map(|row| text(row))? } else { rest })
        })
        .collect();
    let method: Vec<String> = rows
        .iter()
        .map(|row| text(row))
        .filter(|text| {
            let digits = text.contains(|c: char| c.is_ascii_digit());
            any(BRANDS, text) || (any(SAVED_MARKS, text) && digits) || any(WALLETS, text)
        })
        .collect();
    let choices: Vec<Value> = rows
        .iter()
        .filter(|row| has(row, CHOICES))
        .map(|row| json!([label(row), row["value"]]))
        .collect();
    json!({
        "address": address, "button": [target["role"], label(target)], "amount": amount,
        "numbers": numbers, "payee": payee, "method": method, "choices": choices,
    })
}

/// Whether a control's name says it finishes a page, so it pays when that page shows a payment.
fn finishes(row: &Value) -> bool {
    has(row, BUTTONS) && names(row).iter().any(|name| starts(name, FINISHES) && !any(CONTACTS, name))
}

/// Whether pressing a control pays: its name says so, or it finishes a page that shows a payment.
fn pressed(row: &Value, read: Option<&Value>) -> bool {
    names(row).iter().any(|name| pays(row, name)) || (finishes(row) && read.is_some_and(payment_page))
}

fn submits(field: &Value) -> bool {
    has(field, FIELDS) && field["in_web_content"] == true && field["subrole"] != "AXSearchField"
}

/// Whether the rest of the page decides if this control pays, so a cut read cannot answer.
pub(super) fn page_decides(row: &Value, returns: bool) -> bool {
    finishes(row) || (returns && submits(row))
}

/// Whether pressing some control in the window would need a card.
pub(super) fn commits(read: &Value) -> bool {
    payment_page(read) || rows(read).into_iter().any(|row| {
        (has(row, BUTTONS) || row["role"] == "AXCheckBox") && pressed(row, None)
    })
}

/// The commitment gate: an input needs a card only when a control's name, the worker's own
/// statement or a payment on this page says it pays.
pub(super) fn gate(input: &Input, effect: Option<Effect>, read: Option<&Value>) -> Option<Card> {
    let pays = effect == Some(Effect::Payment)
        || match input {
            Input::Press(row) => pressed(row, read),
            Input::Return { field, default } => {
                default.is_some_and(|row| pressed(row, read))
                    || if has(field, FIELDS) {
                        submits(field) && read.is_some_and(payment_page)
                    } else {
                        pressed(field, read)
                    }
            }
        };
    pays.then_some(Card::Payment)
}

/// The commitment gate's answer for one input, judged on a read of its window.
pub(super) struct Judged {
    pub card: Option<Card>,
    pub label: String,
    /// Whether the whole window was read.
    pub read: bool,
    /// How the host sends a click at a point, chosen from the read that was judged.
    pub aim: Option<super::aim::Aim>,
}

/// Whether a judged input may go. An approved input goes only when its card is of the kind the
/// input needs and its page was read.
pub(super) fn admit(judged: &Judged, approved: Option<Card>) -> Result<(), &'static str> {
    match (judged.card, approved) {
        (_, Some(_)) if !judged.read => Err("target_unverified"),
        (Some(card), approved) if approved != Some(card) => Err("action_needs_card"),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn button(label: &str) -> Value {
        json!({"role":"AXButton","label":label,"in_web_content":true,"walk_order":10})
    }

    fn field(label: &str) -> Value {
        json!({"role":"AXTextField","label":label,"in_web_content":true,"walk_order":20})
    }

    fn page(rows: &[Value]) -> Value {
        json!({"elements": rows, "observations": []})
    }

    fn plain() -> Value {
        page(&[json!({"role":"AXStaticText","value":"Your appointment","walk_order":1})])
    }

    fn due() -> Value {
        json!({"elements": [], "observations": [
            {"role":"AXStaticText","value":"Amount due","walk_order":1},
            {"role":"AXStaticText","value":"$42.00","walk_order":2},
        ]})
    }

    fn saved() -> Value {
        page(&[
            json!({"role":"AXRadioButton","label":"Visa •••• 4242","in_web_content":true,"walk_order":3}),
        ])
    }

    fn press(row: &Value, effect: Effect, read: &Value) -> Option<Card> {
        gate(&Input::Press(row), Some(effect), Some(read))
    }

    #[test]
    fn a_name_that_pays_needs_a_card_whatever_the_worker_stated() {
        for label in [
            "Pay",
            "Pay $42.00",
            "Confirm and pay",
            "Purchase",
            "Order now",
            "Confirm payment",
            "Complete purchase",
            "Place your order",
            "Buy with one click",
            "Transfer funds",
            "确认支付",
            "立即购买",
        ] {
            assert_eq!(press(&button(label), Effect::Continue, &plain()), Some(Card::Payment), "{label}");
        }
        assert_eq!(gate(&Input::Press(&button("Pay")), None, Some(&plain())), Some(Card::Payment));
        let mut titled = button("Next");
        titled["description"] = json!("Pay everything");
        assert_eq!(press(&titled, Effect::Continue, &plain()), Some(Card::Payment));
    }

    #[test]
    fn an_ordinary_control_needs_no_card() {
        for label in [
            "Next", "Continue", "Confirm", "Book now", "Checkout", "Save", "Accept all cookies",
            "Orders", "Order history", "Payment methods", "付款方式", "Send code", "Send me a sign-in link", "发送验证码", "Sign in", "确认", "",
            "Send", "发送", "Delete account", "Cancel my order", "Change your password", "I agree", "Accept terms", "Submit",
        ] {
            for effect in [Some(Effect::Continue), Some(Effect::Other), None] {
                assert_eq!(gate(&Input::Press(&button(label)), effect, Some(&plain())), None, "{label}");
            }
        }
        let link = json!({"role":"AXLink","label":"Buy again","in_web_content":true,"walk_order":10});
        assert_eq!(press(&link, Effect::Continue, &plain()), None);
    }

    #[test]
    fn a_page_named_after_paying_is_not_a_control_that_pays() {
        for role in ["AXWebArea", "AXWindow"] {
            let page = json!({"role":role,"label":"Review & Pay | Theatre","walk_order":1});
            assert_eq!(press(&page, Effect::Continue, &due()), None, "{role}");
        }
        let text = json!({"role":"AXStaticText","value":"","label":"Pay $42.00","walk_order":2});
        assert_eq!(press(&text, Effect::Continue, &due()), Some(Card::Payment));
    }

    #[test]
    fn a_stated_payment_needs_a_card() {
        assert_eq!(press(&button("Next"), Effect::Payment, &plain()), Some(Card::Payment));
        for effect in ["send", "delete", "account"] {
            let effect = serde_json::from_value(json!(effect)).unwrap();
            assert_eq!(press(&button("Next"), effect, &plain()), None);
        }
    }

    #[test]
    fn a_terms_checkbox_only_needs_a_card_when_it_pays() {
        let mut checkbox = json!({"role":"AXCheckBox","label":"I agree to the terms before submitting"});
        assert_eq!(press(&checkbox, Effect::Continue, &due()), None);
        for label in ["I agree to pay $42.00", "I consent to transfer funds", "I agree to the terms and confirm my order"] {
            checkbox["label"] = json!(label);
            assert_eq!(press(&checkbox, Effect::Continue, &plain()), Some(Card::Payment), "{label}");
            assert!(commits(&page(std::slice::from_ref(&checkbox))), "{label}");
        }
    }

    #[test]
    fn only_a_button_that_finishes_a_payment_page_asks_there() {
        for read in [due(), saved()] {
            for label in ["Confirm", "Submit", "Complete booking", "确认"] {
                assert_eq!(press(&button(label), Effect::Continue, &read), Some(Card::Payment), "{label}");
            }
            for label in ["Next", "Continue", "Apply coupon", "Back", "Confirm email", "确认邮箱"] {
                assert_eq!(press(&button(label), Effect::Continue, &read), None, "{label}");
            }
        }
        assert_eq!(gate(&Input::Press(&button("Confirm")), None, None), None);
    }

    #[test]
    fn only_a_finishing_control_or_a_form_needs_the_rest_of_the_page() {
        for (label, needs) in [("Zimbabwe", false), ("Next", false), ("Pay", false), ("Confirm email", false),
                               ("Confirm", true), ("Submit", true), ("完成", true)] {
            assert_eq!(page_decides(&button(label), false), needs, "{label}");
        }
        let mut typed = json!({"role":"AXTextField","in_web_content":true});
        assert!(page_decides(&typed, true));
        assert!(!page_decides(&typed, false));
        typed["subrole"] = json!("AXSearchField");
        assert!(!page_decides(&typed, true));
    }

    #[test]
    fn return_presses_the_default_button_or_submits_a_payment_form() {
        let returns = |field: &Value, default: Option<&Value>, read: &Value| {
            gate(&Input::Return { field, default }, Some(Effect::Continue), Some(read))
        };
        let pay = button("Pay $4.00");
        assert_eq!(returns(&field("Name"), Some(&pay), &plain()), Some(Card::Payment));
        let submit = button("Submit");
        assert_eq!(returns(&field("Name"), Some(&submit), &plain()), None);
        assert_eq!(returns(&pay, None, &plain()), Some(Card::Payment));
        assert_eq!(returns(&field("Name"), None, &due()), Some(Card::Payment));
        assert_eq!(returns(&field("Name"), None, &plain()), None);
        let address = json!({"role":"AXTextField","label":"Address and search bar"});
        let mut search = field("Search");
        search["subrole"] = json!("AXSearchField");
        for row in [address, search, json!({})] {
            assert_eq!(returns(&row, None, &due()), None, "{row}");
        }
    }

    #[test]
    fn a_payment_method_is_a_card_field_a_saved_card_or_a_wallet_not_a_mention() {
        for row in [
            json!({"role":"AXTextField","label":"Card number"}),
            json!({"role":"AXTextField","placeholder":"CVC"}),
            json!({"role":"AXRadioButton","label":"Mastercard ending in 1881"}),
            json!({"role":"AXPopUpButton","value":"Card •••• 4242"}),
            json!({"role":"AXButton","label":"Apple Pay"}),
            json!({"role":"AXButton","label":"支付宝"}),
        ] {
            assert!(
                payment_method_shown(&page(std::slice::from_ref(&row))),
                "{row}"
            );
        }
        for row in [
            json!({"role":"AXStaticText","value":"Visa •••• 4242"}),
            json!({"role":"AXMenuItem","label":"Visa •••• 4242"}),
            json!({"role":"AXLink","label":"Payment methods"}),
            json!({"role":"AXTextField","label":"Search"}),
        ] {
            assert!(
                !payment_method_shown(&page(std::slice::from_ref(&row))),
                "{row}"
            );
        }
    }

    #[test]
    fn a_payment_page_shows_a_method_or_an_amount_due() {
        assert!(payment_page(&due()));
        assert!(payment_page(&saved()));
        assert!(!payment_page(&plain()));
        let total = json!({"observations": [
            {"role":"AXStaticText","value":"Total","walk_order":1},
            {"role":"AXStaticText","value":"Items","walk_order":2},
            {"role":"AXStaticText","value":"€12,50","walk_order":3},
        ]});
        assert!(payment_page(&total));
        let subtotal = json!({"observations": [
            {"role":"AXStaticText","value":"Subtotal $12.00","walk_order":1},
        ]});
        assert!(!payment_page(&subtotal));
        let far = json!({"observations": [
            {"role":"AXStaticText","value":"Total","walk_order":1},
            {"role":"AXStaticText","value":"a","walk_order":2},
            {"role":"AXStaticText","value":"b","walk_order":3},
            {"role":"AXStaticText","value":"$12","walk_order":4},
        ]});
        assert!(!payment_page(&far));
        assert!(payment_page(&page(&[
            json!({"role":"AXStaticText","value":"应付 ¥88"})
        ])));
    }

    fn checkout(shown: &[(&str, &str)]) -> Value {
        let rows: Vec<Value> = shown
            .iter()
            .enumerate()
            .map(|(at, (role, text))| match *role {
                "AXStaticText" => json!({"role":role,"value":text,"in_web_content":true,"walk_order":at}),
                "AXButton" => json!({"role":role,"label":text,"in_web_content":true,"walk_order":at}),
                _ => json!({"role":role,"label":text,"value":0,"in_web_content":true,"walk_order":at}),
            })
            .collect();
        page(&rows)
    }

    fn facts_of(read: &Value) -> Value {
        let target = rows(read).into_iter().find(|row| row["role"] == "AXButton").unwrap();
        payment_facts(read, target, Some("https://shop.example/pay?invoice=7"))
    }

    fn facts(shown: &[(&str, &str)]) -> Value {
        facts_of(&checkout(shown))
    }

    const SHOP: [(&str, &str); 10] = [
        ("AXStaticText", "Invoice #INV-2026-7"),
        ("AXStaticText", "Order expires in 09:59"),
        ("AXStaticText", "Subtotal (2 items) $40.00"),
        ("AXStaticText", "Amount due"),
        ("AXStaticText", "$42.00"),
        ("AXStaticText", "Paid to"),
        ("AXStaticText", "Acme Store"),
        ("AXRadioButton", "Visa ending in 4242"),
        ("AXCheckBox", "Add insurance"),
        ("AXButton", "Next"),
    ];

    #[test]
    fn payment_facts_name_what_a_payment_card_approved() {
        assert_eq!(
            facts(&SHOP),
            json!({
                "address": "https://shop.example/pay?invoice=7", "button": ["AXButton", "next"],
                "amount": ["42.00", "$"], "numbers": ["inv-2026-7"], "payee": ["acme store"],
                "method": ["visa ending in 4242"],
                "choices": [["visa ending in 4242", 0], ["add insurance", 0]],
            })
        );
        let read = checkout(&SHOP);
        assert_eq!(payment_facts(&read, rows(&read)[9], None)["address"], Value::Null);
    }

    #[test]
    fn payment_facts_change_with_what_the_payment_depends_on() {
        let before = facts(&SHOP);
        let changed = |at: usize, row: (&'static str, &'static str)| {
            let mut shown = SHOP;
            shown[at] = row;
            facts(&shown)
        };
        assert_eq!(changed(1, ("AXStaticText", "Order expires in 09:58")), before);
        assert_eq!(changed(2, ("AXStaticText", "Subtotal (2 items) $41.00")), before);
        for (at, row) in [
            (0, ("AXStaticText", "Invoice #INV-2026-8")),
            (4, ("AXStaticText", "$45.00")),
            (4, ("AXStaticText", "€42.00")),
            (6, ("AXStaticText", "Other Store")),
            (7, ("AXRadioButton", "Mastercard ending in 1111")),
            (9, ("AXButton", "Continue")),
        ] {
            assert_ne!(changed(at, row), before, "{row:?}");
        }
        let mut insured = checkout(&SHOP);
        insured["elements"][8]["value"] = json!(1);
        assert_ne!(facts_of(&insured), before);
    }

    #[test]
    fn an_amount_due_must_be_the_only_one() {
        let amount = |shown: &[(&str, &str)]| facts(shown)["amount"].clone();
        let pay = ("AXButton", "Pay");
        assert_eq!(amount(&[("AXStaticText", "Total: 42,00 €"), pay]), json!(["42,00", "€"]));
        let in_button = [("AXStaticText", "Total"), ("AXStaticText", "$9"), ("AXButton", "Pay $42")];
        assert_eq!(amount(&in_button), json!(["42", "$"]));
        assert_eq!(amount(&[("AXStaticText", "应付 ¥88"), pay]), json!(["88", "¥"]));
        assert_eq!(amount(&[("AXStaticText", "应付88元"), pay]), json!(["88", "元"]));
        assert_eq!(amount(&[("AXButton", "支付88.50元")]), json!(["88.50", "元"]));
        let two_totals = [("AXStaticText", "Total $40"), ("AXStaticText", "Total $42"), pay];
        assert_eq!(amount(&two_totals), Value::Null);
        let two_due = [("AXStaticText", "Due now $40"), ("AXStaticText", "Due today $42"), pay];
        assert_eq!(amount(&two_due), Value::Null);
        let same_twice = [("AXStaticText", "Total $42"), ("AXStaticText", "Total $42"), pay];
        assert_eq!(amount(&same_twice), json!(["42", "$"]));
        assert_eq!(amount(&[("AXStaticText", "Item $42"), pay]), Value::Null);
    }

    #[test]
    fn an_input_goes_only_with_a_card_of_its_own_kind() {
        let judged = |card, read| Judged { card, label: String::new(), read, aim: None };
        assert_eq!(admit(&judged(None, true), None), Ok(()));
        assert_eq!(admit(&judged(None, false), None), Ok(()));
        assert_eq!(admit(&judged(Some(Card::Payment), true), None), Err("action_needs_card"));
        assert_eq!(admit(&judged(Some(Card::Payment), true), Some(Card::Payment)), Ok(()));
        assert_eq!(admit(&judged(Some(Card::Payment), true), Some(Card::Other)), Err("action_needs_card"));
        assert_eq!(admit(&judged(None, true), Some(Card::Other)), Ok(()));
        assert_eq!(admit(&judged(Some(Card::Payment), false), Some(Card::Payment)), Err("target_unverified"));
    }

    #[test]
    fn card_kinds_use_the_daemon_names() {
        for (name, card) in [
            ("payment", Card::Payment), ("send", Card::Other), ("delete", Card::Other),
            ("account", Card::Other), ("step", Card::Other), ("unclear", Card::Other),
        ] {
            assert_eq!(serde_json::from_value::<Card>(json!(name)).unwrap(), card);
        }
        assert_eq!(serde_json::from_value::<Effect>(json!("continue")).unwrap(), Effect::Continue);
    }
}
