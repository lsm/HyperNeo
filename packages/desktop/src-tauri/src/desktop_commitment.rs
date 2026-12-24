#![cfg_attr(not(test), allow(dead_code))]

use serde_json::{json, Value};

/// The effect a worker states for one input.
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Effect {
    Continue,
    Payment,
    Send,
    Delete,
    Account,
}

/// The card an input needs. `Step` and `Unclear` order below the kinds a label or a statement names.
#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub(super) enum Card {
    Step,
    Unclear,
    Payment,
    Send,
    Delete,
    Account,
}

impl Card {
    /// The effect a card states through its kind.
    pub(super) fn effect(self) -> Effect {
        match self {
            Card::Step | Card::Unclear => Effect::Continue,
            Card::Payment => Effect::Payment,
            Card::Send => Effect::Send,
            Card::Delete => Effect::Delete,
            Card::Account => Effect::Account,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Mode {
    Task,
    Step,
}

/// One input, with the rows of the window read it acts on.
pub(super) enum Input<'a> {
    Press(&'a Value),
    Return {
        field: &'a Value,
        default: Option<&'a Value>,
    },
    Code(&'a Value),
}

const PAYS: &str = "pay|buy|purchase";
const PAYS_ZH: &str = "支付|付款|购买|購買";
const PAY_FIRST: &str = "order|transfer|下单|下單|转账|轉帳";
const SEND_FIRST: &str = "send|发送|發送|傳送";
const DELETE_FIRST: &str = "delete|remove|删除|刪除|移除|取消订单|取消訂單";
const ACCOUNT_FIRST: &str = "accept|agree|save|同意|接受|保存|儲存";
const ACCOUNT_PHRASES: &str = "change account|change settings|change password";
const ACCOUNT_ZH: &str = "更改账户|修改账户|更改帳戶|修改帳戶|更改密码|修改密码|更改密碼|修改密碼";
const FILLERS: &str = "a|an|the|my|your|this";
const STOPS: &str = "confirm|submit|book|complete|final|reserve|checkout|subscribe";
const STOPS_ZH: &str = "确认|確認|提交|送出|预订|預訂|预约|預約|完成|订阅|訂閱|结账|結帳|結賬";
const CHANGES: &str = "sign out|signout|log out|logout|unsubscribe|choose file|upload|\
    登出|退出登录|退出登錄|注销|註銷|上传|上傳|选择文件|選擇檔案|取消订阅|取消訂閱";
const CONTACT_VERBS: &str = "confirm|submit|确认|確認|提交";
const CONTACTS: &str =
    "email|e-mail|email address|your email|phone|phone number|your phone number|\
    mobile number|邮箱|电子邮件|電子郵件|手机号|手机号码|手機號碼|电话号码";
const HELPERS: &str = "apply coupon|apply promo code|apply code|apply discount|edit|change|\
    show details|hide details|details|help|close|back|increase quantity|decrease quantity|\
    使用优惠券|使用優惠券|应用优惠码|編輯|编辑|修改|更改|查看详情|帮助|关闭|關閉|返回";
const COUPON: &str = "coupon|promo|voucher|优惠|優惠";
const QUANTITY: &str = "quantity|qty|数量|數量";
const FIELDS: &str = "AXTextField|AXTextArea|AXComboBox";
const CHOICES: &str = "AXRadioButton|AXCheckBox|AXPopUpButton";
const ADJUSTERS: &str = "AXSlider|AXIncrementor|AXRadioGroup|AXComboBox|AXMenuButton";
const BUTTONS: &str = "AXButton|AXLink";
const CARD_FIELDS: &str =
    "card number|cardnumber|cc-number|cvc|cvv|expiration date|expiry|卡号|卡號";
const BRANDS: &str = "visa|mastercard|amex|american express|discover|unionpay|jcb|银联|銀聯";
const SAVED_MARKS: &str = "ending in|••|**|尾号|尾號";
const WALLETS: &str = "apple pay|google pay|paypal|shop pay|amazon pay|支付宝|支付寶|微信支付";
const DUE: &str =
    "amount due|due now|due today|balance due|to pay|应付|應付|实付|實付|合计|合計|总计|總計";
const MONEY: &str = "$|€|£|¥|￥|₹|usd|eur|gbp|cny|jpy|元";
pub(super) const ADDRESS: &str = "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD";
const NUMBERS: &str = "invoice|order|receipt|reference|发票|發票|订单|訂單";
const NUMBER_MARKS: &str = "number|no.|no|id|编号|編號|号|號";
const EXTENSIONS: &str = "chrome-extension|moz-extension|safari-web-extension";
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

/// Rule 1: a label that commits needs its own kind of card, whatever the worker stated.
fn label_card(label: &str) -> Option<Card> {
    let mut words = words(label);
    words.retain(|word| !one_of(FILLERS, word));
    let phrase = words.join(" ");
    let pays = words
        .iter()
        .any(|word| list(PAYS).any(|verb| word.starts_with(verb)))
        || any(PAYS_ZH, label);
    if pays || phrase.starts_with("place order") || starts(label, PAY_FIRST) {
        Some(Card::Payment)
    } else if starts(label, SEND_FIRST) {
        Some(Card::Send)
    } else if starts(label, DELETE_FIRST) || phrase.starts_with("cancel order") {
        Some(Card::Delete)
    } else if starts(label, ACCOUNT_FIRST)
        || starts(label, ACCOUNT_ZH)
        || list(ACCOUNT_PHRASES).any(|start| phrase.starts_with(start))
    {
        Some(Card::Account)
    } else {
        None
    }
}

fn stops(label: &str) -> bool {
    words(label).iter().any(|word| one_of(STOPS, word)) || any(STOPS_ZH, label)
}

/// A label that starts with a word that commits, which asks on any element; a button also asks for a later stop word.
fn leads(label: &str) -> bool {
    [PAYS, PAYS_ZH, PAY_FIRST, SEND_FIRST, DELETE_FIRST, ACCOUNT_FIRST, STOPS, STOPS_ZH]
        .iter()
        .any(|verbs| starts(label, verbs))
        || label.starts_with("place order")
}

fn contact(label: &str) -> bool {
    list(CONTACT_VERBS).any(|verb| {
        label
            .strip_prefix(verb)
            .is_some_and(|rest| one_of(CONTACTS, rest.trim()))
    })
}

/// The browser's own address field, by the name Safari gives it.
pub(super) fn addressed(row: &Value) -> bool {
    row["automation_id"] == ADDRESS && row["in_web_content"] != true
}

/// Text that Return in an address field only opens or searches for. Any other scheme may do more:
/// `javascript:` runs in the page and can press its buttons.
pub(super) fn opens(text: &str) -> bool {
    let text = text.trim_start();
    !text.contains(char::is_control)
        && text.split_once(':').is_none_or(|(head, _)| {
            ["http", "https", "about", "localhost"].iter().any(|name| head.eq_ignore_ascii_case(name))
                || head.contains(['.', '/', '?', ' '])
        })
}

fn text_entry(row: &Value) -> bool {
    has(row, FIELDS) && row["subrole"] != "AXSearchField" && !addressed(row)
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

fn near(read: &Value, target: &Value, words: &'static str, fields_only: bool) -> bool {
    let Some(at) = target["walk_order"].as_i64() else {
        return false;
    };
    rows(read).into_iter().any(|row| {
        row["walk_order"]
            .as_i64()
            .is_some_and(|order| order != at && (order - at).abs() <= 3)
            && (!fields_only || has(row, FIELDS))
            && any(words, &text(row))
    })
}

/// A button that only adjusts or explains a payment page.
fn helper(read: &Value, target: &Value) -> bool {
    let label = label(target);
    one_of(HELPERS, &label)
        || (one_of("apply|应用|使用", &label) && near(read, target, COUPON, true))
        || (one_of("+|-|−|–", &label) && near(read, target, QUANTITY, false))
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

#[derive(Clone, Copy, PartialEq)]
enum Act {
    Press,
    Return,
    Code,
}

/// Rules 3 to 5 for one element; they only ever ask for a `step` or `unclear` card.
fn judge(row: &Value, act: Act, mode: Mode, seen: bool, read: Option<&Value>) -> Option<Card> {
    let paying = read.is_none_or(payment_page);
    let press = act == Act::Press;
    let button = press && (has(row, BUTTONS) || row["role"].is_null());
    let stop = names(row)
        .iter()
        .any(|name| (button && stops(name)) || (act != Act::Code && leads(name)));
    let entry = act == Act::Return && text_entry(row);
    let code = act == Act::Code && paying;
    if press && contact(&label(row)) && !(seen && paying) {
        return (mode == Mode::Step).then_some(Card::Step);
    }
    let any_button = button
        && paying
        && read.is_none_or(|read| {
            let web = rows(read).iter().any(|row| row["in_web_content"] == true);
            (!web || row["in_web_content"] == true) && !helper(read, row)
        });
    if seen && (stop || any_button || entry || code) {
        return Some(Card::Unclear);
    }
    (!seen && mode == Mode::Step && (stop || entry || code))
        .then_some(Card::Step)
}

/// The commitment gate: no card, or the one kind of card an input needs. `read` is `None` when
/// the full window read failed twice; the page then counts as a payment page with a method.
pub(super) fn gate(
    input: &Input,
    effect: Option<Effect>,
    mode: Mode,
    seen: bool,
    read: Option<&Value>,
) -> Option<Card> {
    let targets: Vec<(&Value, Act)> = match input {
        Input::Press(row) => vec![(row, Act::Press)],
        Input::Code(row) => vec![(row, Act::Code)],
        Input::Return { field, default } => default
            .iter()
            .map(|row| (*row, Act::Press))
            .chain([(*field, if has(field, FIELDS) { Act::Return } else { Act::Press })])
            .collect(),
    };
    let mut pressed = targets.iter().filter(|(_, act)| *act == Act::Press);
    if let Some(card) = pressed.find_map(|(row, _)| names(row).iter().find_map(|name| label_card(name))) {
        return Some(card);
    }
    let stated = match effect {
        None | Some(Effect::Continue) => None,
        Some(Effect::Payment) => Some(Card::Payment),
        Some(Effect::Send) => Some(Card::Send),
        Some(Effect::Delete) => Some(Card::Delete),
        Some(Effect::Account) => Some(Card::Account),
    };
    if stated.is_some() {
        return stated;
    }
    let mode = if effect.is_none() { Mode::Step } else { mode };
    let seen = seen || read.is_none_or(payment_method_shown);
    targets
        .into_iter()
        .filter_map(|(row, act)| judge(row, act, mode, seen, read))
        .max()
}

/// Whether an approved card covers the card an input needs. A payment card also covers `unclear`.
pub(super) fn covers(needed: Card, approved: Card) -> bool {
    needed == approved || (needed == Card::Unclear && approved == Card::Payment)
}

/// The commitment gate's answer for one input, judged on a full read of its window.
pub(super) struct Judged {
    pub card: Option<Card>,
    pub label: String,
    pub read: bool,
    /// Return may press a default button that needs a card of its own, which no step grant names.
    pub default: bool,
    /// How the host sends a click at a point, chosen from the read that was judged.
    pub aim: Option<super::aim::Aim>,
    /// The typed text ends in a line break that only opens it in the browser's address field.
    pub opens: bool,
}

/// Whether a judged input may go: `Ok(true)` when only a step grant can still cover it. An
/// approved input goes only when its card covers what the input needs and its page was read.
pub(super) fn admit(judged: &Judged, approved: Option<Card>) -> Result<bool, &'static str> {
    match (judged.card, approved) {
        (_, Some(_)) if !judged.read => Err("target_unverified"),
        (None, _) => Ok(false),
        (Some(card), Some(approved)) if covers(card, approved) => Ok(false),
        (Some(Card::Step), None) => Ok(true),
        _ => Err("action_needs_card"),
    }
}

pub(super) fn https_origin(address: &str) -> Option<String> {
    url::Url::parse(address)
        .ok()
        .filter(|url| url.scheme() == "https")
        .map(|url| url.origin().ascii_serialization())
}

/// A control in a page whose value a press or an arrow key changes.
fn chooses(row: &Value) -> bool {
    row["in_web_content"] == true && (has(row, CHOICES) || has(row, ADJUSTERS))
}

/// An arrow key that changes no value in a page. Without a focused row, any control in the page
/// that arrows can change may have the focus, and a partial read may leave one out.
pub(super) fn arrow_browses(read: &Value, focused: Option<&Value>, whole: bool) -> bool {
    match focused {
        Some(row) => !chooses(row),
        None => whole && !rows(read).iter().any(|row| chooses(row)),
    }
}

/// A press that only looks around: the control holds no value to change, and none of its names
/// says that it submits or commits. A button without a name does not say.
fn browses(row: &Value) -> bool {
    let names = names(row);
    let unnamed = names.is_empty() && (has(row, BUTTONS) || row["role"] == "AXImage");
    row["web_origin"].is_string()
        && !chooses(row)
        && !unnamed
        && !names.iter().any(|name| {
            label_card(name).is_some()
                || leads(name)
                || stops(name)
                || list(CHANGES).any(|start| name.starts_with(start))
        })
}

/// The origin that answers for a row in a page. A browser extension's frame, such as a password
/// manager's popup, has none of its own; only the browser can give a frame that address, so the
/// page that shows it answers for it.
fn site_of<'a>(read: &'a Value, row: &'a Value) -> Option<&'a str> {
    let rows = read["elements"].as_array()?;
    let mut row = row;
    for _ in 0..rows.len() {
        if let Some(origin) = row["web_origin"].as_str() {
            return Some(origin);
        }
        if row["role"] == "AXWebArea" {
            let (scheme, _) = row["url"].as_str()?.split_once("://")?;
            if !one_of(EXTENSIONS, scheme) {
                return None;
            }
        }
        let parent = row["parent_index"].as_u64()?;
        row = rows.iter().find(|row| row["element_index"] == parent)?;
    }
    None
}

/// What a whole-task call may fill in or submit: every address on the domain of a site the human
/// listed, and the one origin an approved payment names.
#[derive(Debug, Default)]
pub(super) struct Sites {
    pub(super) listed: Vec<String>,
    pub(super) paid: Option<String>,
}

impl Sites {
    fn cover(&self, origin: &str) -> bool {
        let domain = domain(origin);
        self.paid.iter().chain(&self.listed).any(|site| site.eq_ignore_ascii_case(origin))
            || (domain.is_some() && self.listed.iter().any(|site| self::domain(site) == domain))
    }
}

/// The domain one owner registered, and the port. Hosts under a suffix that many owners share,
/// such as github.io, have separate domains; an IP address or a private name has none.
fn domain(origin: &str) -> Option<(String, Option<u16>)> {
    let url = url::Url::parse(origin).ok().filter(|url| url.scheme() == "https")?;
    let Some(url::Host::Domain(host)) = url.host() else {
        return None;
    };
    let domain = psl::domain(host.as_bytes()).filter(|domain| domain.suffix().is_known())?;
    Some((String::from_utf8(domain.as_bytes().to_vec()).ok()?, url.port()))
}

/// Whole task: whether an input may act on what it targets. The site is the origin of the web
/// area that holds the target, so a frame counts as its own site. The browser's own controls and
/// a window without web content have none. Any site may be looked at; only a listed one may be
/// filled in or submitted. An unknown target needs every page and
/// every control in one listed; a text row, which takes no input, carries no origin.
pub(super) fn site_allowed(
    read: &Value,
    targets: &[Option<&Value>],
    sites: &Sites,
    press: bool,
) -> bool {
    let listed = |origin: Option<&str>| origin.is_some_and(|origin| sites.cover(origin));
    let rows = rows(read);
    let web = rows.iter().any(|row| row["in_web_content"] == true);
    let mut areas = rows.iter().filter(|row| row["role"] == "AXWebArea").peekable();
    let mut controls = read["elements"].as_array().into_iter().flatten();
    let known = areas.peek().is_some()
        && areas.all(|area| listed(site_of(read, area)))
        && controls.all(|row| row["in_web_content"] != true || listed(site_of(read, row)));
    targets.iter().all(|target| match target {
        None => !web || known,
        Some(row) if row["in_web_content"] != true => true,
        Some(row) => listed(site_of(read, row)) || (press && browses(row)),
    })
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

    fn press(row: &Value, effect: Effect, mode: Mode, seen: bool, read: &Value) -> Option<Card> {
        gate(&Input::Press(row), Some(effect), mode, seen, Some(read))
    }

    const BOTH: [Mode; 2] = [Mode::Task, Mode::Step];

    #[test]
    fn labels_that_commit_need_their_own_card_whatever_the_worker_stated() {
        for (label, card) in [
            ("Pay", Card::Payment),
            ("Purchase", Card::Payment),
            ("Order now", Card::Payment),
            ("Confirm payment", Card::Payment),
            ("Complete purchase", Card::Payment),
            ("Place order", Card::Payment),
            ("Place an order", Card::Payment),
            ("Place your order", Card::Payment),
            ("Buy with one click", Card::Payment),
            ("Transfer funds", Card::Payment),
            ("确认支付", Card::Payment),
            ("立即购买", Card::Payment),
            ("下单", Card::Payment),
            ("Send", Card::Send),
            ("发送", Card::Send),
            ("Delete account", Card::Delete),
            ("Remove", Card::Delete),
            ("Cancel order", Card::Delete),
            ("Cancel an order", Card::Delete),
            ("Cancel my order", Card::Delete),
            ("取消订单", Card::Delete),
            ("Accept", Card::Account),
            ("Agree", Card::Account),
            ("同意", Card::Account),
            ("Save changes", Card::Account),
            ("Change account settings", Card::Account),
            ("Change your password", Card::Account),
            ("修改密码", Card::Account),
        ] {
            for mode in BOTH {
                assert_eq!(
                    press(&button(label), Effect::Continue, mode, false, &plain()),
                    Some(card),
                    "{label}"
                );
            }
        }
        let remove = button("Remove");
        assert_eq!(
            press(&remove, Effect::Payment, Mode::Task, true, &due()),
            Some(Card::Delete)
        );
        assert_eq!(label_card("display options"), None);
        assert_eq!(label_card("cancel"), None);
        assert_eq!(label_card("change"), None);
        assert_eq!(label_card("change quantity"), None);
    }

    #[test]
    fn a_stated_effect_needs_a_card_of_that_kind() {
        let next = button("Next");
        for (effect, card) in [
            (Effect::Payment, Card::Payment),
            (Effect::Send, Card::Send),
            (Effect::Delete, Card::Delete),
            (Effect::Account, Card::Account),
        ] {
            assert_eq!(
                press(&next, effect, Mode::Task, false, &plain()),
                Some(card)
            );
        }
        assert_eq!(
            press(
                &button("Apply coupon"),
                Effect::Payment,
                Mode::Task,
                true,
                &due()
            ),
            Some(Card::Payment)
        );
    }

    #[test]
    fn a_bare_confirm_asks_by_mode_before_a_payment_method_and_always_after() {
        for label in ["Confirm", "Submit", "Book now", "确认"] {
            let row = button(label);
            assert_eq!(
                press(&row, Effect::Continue, Mode::Task, false, &plain()),
                None
            );
            assert_eq!(
                press(&row, Effect::Continue, Mode::Step, false, &plain()),
                Some(Card::Step)
            );
            for mode in BOTH {
                assert_eq!(
                    press(&row, Effect::Continue, mode, true, &plain()),
                    Some(Card::Unclear),
                    "{label}"
                );
            }
        }
        let next = button("Next");
        assert_eq!(
            press(&next, Effect::Continue, Mode::Step, false, &plain()),
            None
        );
        assert_eq!(
            press(&next, Effect::Continue, Mode::Step, true, &plain()),
            None
        );
    }

    #[test]
    fn an_input_without_a_statement_is_judged_step_by_step() {
        let row = button("Confirm");
        assert_eq!(
            gate(&Input::Press(&row), None, Mode::Task, false, Some(&plain())),
            Some(Card::Step)
        );
    }

    #[test]
    fn contact_confirmation_asks_only_in_step_mode_unless_a_payment_page_shows_a_method() {
        for label in ["Confirm email", "Submit phone number", "确认邮箱"] {
            let row = button(label);
            assert_eq!(
                press(&row, Effect::Continue, Mode::Task, false, &plain()),
                None
            );
            assert_eq!(
                press(&row, Effect::Continue, Mode::Task, true, &plain()),
                None
            );
            assert_eq!(
                press(&row, Effect::Continue, Mode::Step, true, &plain()),
                Some(Card::Step)
            );
            for mode in BOTH {
                assert_eq!(
                    press(&row, Effect::Continue, mode, false, &saved()),
                    Some(Card::Unclear),
                    "{label}"
                );
            }
        }
        assert!(!contact("confirm"));
        assert!(!contact("confirm address"));
    }

    #[test]
    fn after_a_payment_method_any_web_button_on_a_payment_page_asks_except_page_helpers() {
        for label in [
            "Next",
            "Continue",
            "Proceed",
            "",
            "Apply and continue",
            "Apply",
        ] {
            for mode in BOTH {
                assert_eq!(
                    press(&button(label), Effect::Continue, mode, true, &due()),
                    Some(Card::Unclear),
                    "{label:?}"
                );
            }
        }
        for label in ["Apply coupon", "Edit", "Show details", "Back", "返回"] {
            for mode in BOTH {
                assert_eq!(
                    press(&button(label), Effect::Continue, mode, true, &due()),
                    None,
                    "{label}"
                );
            }
        }
        let mut read = due();
        read["elements"] = json!([
            {"role":"AXTextField","label":"Promo code","walk_order":9},
            {"role":"AXStaticText","value":"Quantity","walk_order":30},
        ]);
        let apply = button("Apply");
        let plus = json!({"role":"AXButton","label":"+","in_web_content":true,"walk_order":31});
        assert_eq!(
            press(&apply, Effect::Continue, Mode::Task, true, &read),
            None
        );
        assert_eq!(
            press(&plus, Effect::Continue, Mode::Task, true, &read),
            None
        );
        let far = json!({"role":"AXButton","label":"+","in_web_content":true,"walk_order":10});
        assert_eq!(
            press(&far, Effect::Continue, Mode::Task, true, &due()),
            Some(Card::Unclear)
        );
        assert_eq!(
            press(
                &button("Next"),
                Effect::Continue,
                Mode::Task,
                true,
                &plain()
            ),
            None
        );
    }

    #[test]
    fn choosing_a_saved_card_or_a_browser_control_is_not_a_button_press() {
        let radio = json!({"role":"AXRadioButton","label":"Visa •••• 4242","walk_order":3});
        let tab = json!({"role":"AXButton","label":"Reload","in_web_content":false});
        for mode in BOTH {
            assert_eq!(press(&radio, Effect::Continue, mode, true, &saved()), None);
            assert_eq!(press(&tab, Effect::Continue, mode, true, &saved()), None);
        }
    }

    #[test]
    fn a_native_window_is_all_content_so_its_buttons_ask_on_a_payment_page() {
        let next = json!({"role":"AXButton","label":"Next","walk_order":10});
        let edit = json!({"role":"AXButton","label":"Edit","walk_order":10});
        for mode in BOTH {
            assert_eq!(
                press(&next, Effect::Continue, mode, true, &due()),
                Some(Card::Unclear)
            );
            assert_eq!(press(&edit, Effect::Continue, mode, true, &due()), None);
            assert_eq!(press(&next, Effect::Continue, mode, true, &plain()), None);
        }
    }

    #[test]
    fn an_address_field_opens_addresses_and_searches_but_runs_no_script() {
        for text in ["", "https://example.com/a?b=c:d", "HTTP://127.0.0.1:80/", "example.com", "127.0.0.1:8080/start",
            "localhost:3000", "example.com/?next=a:b", "opening hours: museum", "about:blank"] {
            assert!(opens(text), "{text}");
        }
        for text in ["javascript:pay()", " JavaScript:1", "java\tscript:pay()", "data:text/html,x", ":pay()",
            "file:///tmp", "a\nb"] {
            assert!(!opens(text), "{text}");
        }
    }

    #[test]
    fn return_in_a_text_field_asks_by_mode_and_judges_the_default_button() {
        let text = field("Name");
        let search = json!({"role":"AXTextField","subrole":"AXSearchField","in_web_content":true});
        let address = json!({"role":"AXTextField","automation_id":ADDRESS,"in_web_content":false});
        let keys = |field: &Value, default: Option<&Value>, mode: Mode, seen: bool| {
            let input = Input::Return { field, default };
            gate(&input, Some(Effect::Continue), mode, seen, Some(&plain()))
        };
        assert_eq!(keys(&text, None, Mode::Task, false), None);
        assert_eq!(keys(&text, None, Mode::Step, false), Some(Card::Step));
        for mode in BOTH {
            assert_eq!(keys(&text, None, mode, true), Some(Card::Unclear));
            assert_eq!(keys(&search, None, mode, true), None);
            assert_eq!(keys(&address, None, mode, true), None);
        }
        let pay = button("Pay now");
        assert_eq!(
            keys(&search, Some(&pay), Mode::Task, false),
            Some(Card::Payment)
        );
        let confirm = button("Confirm");
        assert_eq!(
            keys(&search, Some(&confirm), Mode::Task, true),
            Some(Card::Unclear)
        );
    }

    #[test]
    fn a_one_time_code_asks_only_on_a_payment_page() {
        let code = field("Verification code");
        let enter = |mode: Mode, seen: bool, read: &Value| {
            gate(
                &Input::Code(&code),
                Some(Effect::Continue),
                mode,
                seen,
                Some(read),
            )
        };
        for mode in BOTH {
            assert_eq!(enter(mode, true, &plain()), None);
            assert_eq!(enter(mode, true, &due()), Some(Card::Unclear));
        }
        assert_eq!(enter(Mode::Task, false, &due()), None);
        assert_eq!(enter(Mode::Step, false, &due()), Some(Card::Step));
        assert_eq!(enter(Mode::Step, false, &plain()), None);
    }

    #[test]
    fn a_stop_word_asks_on_any_pressed_element_and_in_any_of_its_names() {
        for role in ["AXMenuItem", "AXMenuButton", "AXCheckBox", "AXGroup", "AXStaticText"] {
            for label in ["Confirm", "Submit", "Book now", "Final step", "确认", "送出"] {
                let row = json!({"role":role,"label":label});
                assert_eq!(press(&row, Effect::Continue, Mode::Step, false, &plain()), Some(Card::Step));
                assert_eq!(press(&row, Effect::Continue, Mode::Step, true, &plain()), Some(Card::Unclear));
            }
            let counted = json!({"role":role,"label":"2. Submit"});
            assert_eq!(press(&counted, Effect::Continue, Mode::Step, false, &plain()), Some(Card::Step));
            let later = json!({"role":role,"label":"Notes to confirm"});
            assert_eq!(press(&later, Effect::Continue, Mode::Step, false, &plain()), None);
        }
        let named = json!({"role":"AXButton","label":"Continue","title":"Continue","description":"Submit"});
        assert_eq!(press(&named, Effect::Continue, Mode::Step, false, &plain()), Some(Card::Step));
    }

    #[test]
    fn return_on_a_focused_control_presses_it_and_the_default_button() {
        let submit = button("Submit");
        for (focus, default, card) in [
            (button("Cancel"), Some(&submit), Some(Card::Step)),
            (json!({"role":"AXCheckBox","label":"Submit"}), None, Some(Card::Step)),
            (json!({"role":"AXTextField","subrole":"AXSearchField","label":"Book a flight"}), None, Some(Card::Step)),
            (json!({"role":"AXWebArea"}), None, None),
        ] {
            let input = Input::Return { field: &focus, default };
            assert_eq!(gate(&input, None, Mode::Step, false, Some(&plain())), card, "{focus}");
        }
    }

    #[test]
    fn a_field_label_does_not_commit() {
        let search =
            json!({"role":"AXTextField","subrole":"AXSearchField","label":"Search payments"});
        let code = field("Payment verification code");
        for mode in BOTH {
            for input in [
                Input::Return {
                    field: &search,
                    default: None,
                },
                Input::Code(&code),
            ] {
                let card = gate(&input, Some(Effect::Continue), mode, true, Some(&plain()));
                assert_eq!(card, None);
            }
        }
    }

    #[test]
    fn a_browser_tab_is_not_a_payment_sighting() {
        let tabs = |web: bool| {
            json!({"elements": [
                {"role":"AXRadioButton","label":"Visa","walk_order":1},
                {"role":"AXRadioButton","label":"Order total $12","walk_order":2},
                {"role":"AXButton","label":"Next","in_web_content":web,"walk_order":3},
            ]})
        };
        assert!(!payment_page(&tabs(true)));
        assert!(payment_method_shown(&tabs(false)));
    }

    #[test]
    fn a_failed_read_counts_as_a_payment_page_with_a_method() {
        for label in ["Next", "Apply coupon", "Confirm email"] {
            let row = button(label);
            for mode in BOTH {
                assert_eq!(
                    gate(
                        &Input::Press(&row),
                        Some(Effect::Continue),
                        mode,
                        false,
                        None
                    ),
                    Some(Card::Unclear),
                    "{label}"
                );
            }
        }
        let row = button("Pay");
        assert_eq!(
            gate(
                &Input::Press(&row),
                Some(Effect::Continue),
                Mode::Task,
                false,
                None
            ),
            Some(Card::Payment)
        );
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

    #[test]
    fn a_payment_card_also_covers_an_unclear_one() {
        assert!(covers(Card::Unclear, Card::Payment));
        assert!(covers(Card::Step, Card::Step));
        assert!(!covers(Card::Unclear, Card::Step));
        assert!(!covers(Card::Payment, Card::Unclear));
        assert!(!covers(Card::Delete, Card::Payment));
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
    fn an_input_goes_only_when_its_card_covers_what_the_gate_names() {
        let judged = |card: Option<Card>, read: bool| Judged { card, label: String::new(), read, default: false, aim: None, opens: false };
        let card = "action_needs_card";
        assert_eq!(admit(&judged(None, true), None), Ok(false));
        assert_eq!(admit(&judged(Some(Card::Step), true), None), Ok(true));
        assert_eq!(admit(&judged(Some(Card::Unclear), true), None), Err(card));
        assert_eq!(admit(&judged(Some(Card::Payment), true), None), Err(card));
        assert_eq!(admit(&judged(Some(Card::Unclear), true), Some(Card::Unclear)), Ok(false));
        assert_eq!(admit(&judged(Some(Card::Unclear), true), Some(Card::Payment)), Ok(false));
        assert_eq!(admit(&judged(Some(Card::Unclear), true), Some(Card::Step)), Err(card));
        assert_eq!(admit(&judged(Some(Card::Payment), true), Some(Card::Step)), Err(card));
        assert_eq!(admit(&judged(Some(Card::Payment), true), Some(Card::Unclear)), Err(card));
        assert_eq!(admit(&judged(Some(Card::Delete), true), Some(Card::Delete)), Ok(false));
        assert_eq!(admit(&judged(None, true), Some(Card::Send)), Ok(false));
        assert_eq!(admit(&judged(Some(Card::Unclear), false), Some(Card::Unclear)), Err("target_unverified"));
    }

    #[test]
    fn a_card_states_its_effect_so_it_covers_a_plain_confirm_but_not_another_kind_of_label() {
        let page = json!({"elements": [], "observations": []});
        let confirm = json!({"role": "AXButton", "label": "Confirm"});
        let remove = json!({"role": "AXButton", "label": "Remove"});
        for card in [Card::Payment, Card::Send, Card::Delete, Card::Account] {
            let needed = |row: &Value| {
                gate(&Input::Press(row), Some(card.effect()), Mode::Step, false, Some(&page)).unwrap()
            };
            assert!(covers(needed(&confirm), card));
            assert_eq!(covers(needed(&remove), card), card == Card::Delete);
        }
    }

    #[test]
    fn card_kinds_and_effects_use_the_daemon_names() {
        for (name, card) in [("step", Card::Step), ("unclear", Card::Unclear), ("payment", Card::Payment)] {
            assert_eq!(serde_json::from_value::<Card>(json!(name)).unwrap(), card);
            assert_eq!(serde_json::to_value(card).unwrap(), json!(name));
        }
        assert!(serde_json::from_value::<Card>(json!("clipboard")).is_err());
        assert_eq!(serde_json::from_value::<Effect>(json!("continue")).unwrap(), Effect::Continue);
    }

    fn listed(site: &str) -> Sites {
        Sites { listed: vec![site.to_owned()], paid: None }
    }

    #[test]
    fn a_listed_site_covers_its_domain_and_a_payment_only_its_origin() {
        let cover = |site: &str, origin: &str| listed(site).cover(origin);
        assert!(cover("https://accounts.google.com", "https://myaccount.google.com"));
        assert!(cover("https://www.shop.co.uk", "https://SHOP.co.uk"));
        assert!(!cover("https://google.com", "https://google.com.evil.net"));
        assert!(!cover("https://google.com", "https://notgoogle.com"));
        assert!(!cover("https://google.com", "http://google.com"));
        assert!(!cover("https://google.com", "https://google.com:8443"));
        assert!(!cover("https://a.co.uk", "https://b.co.uk"));
        assert!(!cover("https://alice.github.io", "https://bob.github.io"));
        assert!(!cover("https://10.0.0.1", "https://9.0.0.1"));
        assert!(!cover("https://one.corp", "https://two.one.corp"));
        assert!(cover("https://10.0.0.1", "https://10.0.0.1"));
        assert!(cover("https://one.corp", "https://one.corp"));
        let paid = Sites { listed: vec![], paid: Some("https://pay.google.com".into()) };
        assert!(paid.cover("https://pay.google.com"));
        assert!(!paid.cover("https://google.com"));
    }

    #[test]
    fn whole_task_acts_only_on_a_listed_site_and_its_own_controls() {
        let sites = listed("https://shop.example");
        let row = |role: &str, origin: Option<&str>| {
            json!({"role": role, "in_web_content": origin.is_some(), "web_origin": origin, "walk_order": 1})
        };
        let shop = row("AXButton", Some("https://shop.example"));
        let other = row("AXButton", Some("https://other.example"));
        let frame = row("AXTextField", Some("https://pay.example"));
        let address = json!({"role": "AXTextField", "automation_id": ADDRESS, "walk_order": 0});
        let unread = json!({"role": "AXButton", "in_web_content": true, "walk_order": 2});
        let page = json!({"elements": [&shop, &other, &frame, &address, &unread], "observations": []});
        let native = json!({"elements": [{"role": "AXButton", "label": "OK"}]});
        let allowed = |targets: &[Option<&Value>]| site_allowed(&page, targets, &sites, false);
        assert!(allowed(&[Some(&shop)]));
        assert!(!allowed(&[Some(&other)]));
        assert!(!allowed(&[Some(&frame)]));
        assert!(allowed(&[Some(&address)]));
        assert!(!allowed(&[Some(&unread)]));
        assert!(!allowed(&[None]));
        assert!(!allowed(&[Some(&shop), Some(&other)]));
        assert!(allowed(&[Some(&shop), Some(&address)]));
        assert!(site_allowed(&native, &[None], &sites, false));
        assert!(site_allowed(&page, &[Some(&json!({"in_web_content": true, "web_origin": "HTTPS://SHOP.EXAMPLE"}))], &sites, false));
        assert!(!site_allowed(&page, &[Some(&shop)], &Sites::default(), false));
    }

    #[test]
    fn a_site_that_is_not_listed_can_be_looked_at_but_not_filled_in() {
        let sites = listed("https://shop.example");
        let other = |role: &str, label: &str| {
            json!({"role": role, "label": label, "in_web_content": true, "web_origin": "https://other.example", "walk_order": 1})
        };
        let press = |row: &Value| site_allowed(&page(&[row.clone()]), &[Some(row)], &sites, true);
        assert!(press(&other("AXLink", "Opening hours")));
        assert!(press(&other("AXButton", "Next")));
        assert!(press(&other("AXTextField", "Search")));
        for label in ["Submit", "Confirm", "Pay now", "Send", "Delete", "Accept all", "Save", "提交", "Complete booking", "Log out", "Sign out of all devices", "Unsubscribe", "Choose File", "Upload", "退出登录", ""] {
            assert!(!press(&other("AXButton", label)), "{label}");
        }
        for role in ["AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXSlider", "AXIncrementor", "AXComboBox", "AXMenuButton"] {
            assert!(!press(&other(role, "I agree to the terms")), "{role}");
        }
        assert!(!press(&other("AXImage", "")), "an icon without a name");
        assert!(press(&other("AXGroup", "")) && press(&other("AXTextField", "")));
        let unread = json!({"role": "AXButton", "label": "Next", "in_web_content": true, "walk_order": 1});
        assert!(!press(&unread), "a frame without an origin");
        for role in ["AXComboBox", "AXPopUpButton", "AXSlider", "AXRadioButton"] {
            let row = other(role, "State");
            let shown = json!({"elements": [row]});
            assert!(!arrow_browses(&shown, Some(&row), true), "{role}");
            assert!(!arrow_browses(&shown, None, true), "{role} may have the focus");
        }
        let link = other("AXLink", "Next");
        let shown = json!({"elements": [link]});
        assert!(arrow_browses(&shown, None, true) && arrow_browses(&shown, Some(&link), false));
        assert!(!arrow_browses(&shown, None, false), "a partial read");
        let field = other("AXTextField", "Name");
        assert!(!site_allowed(&page(&[field.clone()]), &[Some(&field)], &sites, false));
        let split = [Some(&field), None];
        assert!(!site_allowed(&page(&[field.clone()]), &split, &sites, true));
    }

    #[test]
    fn an_unknown_focus_is_fine_only_when_every_page_in_the_window_is_listed() {
        let sites = listed("https://shop.example");
        let area = |at: u64, origin: Option<&str>| {
            json!({"role": "AXWebArea", "in_web_content": true, "web_origin": origin, "walk_order": at})
        };
        let typed = |rows: &[Value]| site_allowed(&page(rows), &[None], &sites, false);
        let shop = area(1, Some("https://shop.example"));
        assert!(typed(&[shop.clone()]));
        assert!(!typed(&[shop.clone(), area(2, Some("https://ads.example"))]));
        assert!(!typed(&[shop.clone(), area(2, None)]));
        let field = |origin: Option<&str>| {
            json!({"role": "AXTextField", "in_web_content": true, "web_origin": origin, "walk_order": 2})
        };
        assert!(typed(&[shop.clone(), field(Some("https://shop.example"))]));
        assert!(!typed(&[shop.clone(), field(Some("https://pay.example"))]));
        assert!(!typed(&[shop.clone(), field(None)]));
        let text = json!({"role": "AXStaticText", "in_web_content": true, "walk_order": 2});
        let read = json!({"elements": [shop], "observations": [text]});
        assert!(site_allowed(&read, &[None], &sites, false));
        assert!(!typed(&[json!({"role": "AXButton", "in_web_content": true, "walk_order": 1})]));
    }

    #[test]
    fn an_extension_popup_counts_as_the_page_that_shows_it() {
        let sites = listed("https://shop.example");
        let area = |at: u64, parent: Option<u64>, url: &str, origin: Option<&str>| {
            json!({"role": "AXWebArea", "element_index": at, "parent_index": parent, "walk_order": at,
                "in_web_content": true, "url": url, "web_origin": origin})
        };
        let button = |at: u64, parent: u64, origin: Option<&str>| {
            json!({"role": "AXButton", "label": "Use passkey", "element_index": at, "parent_index": parent,
                "walk_order": at, "in_web_content": true, "web_origin": origin})
        };
        let shop = Some("https://shop.example");
        let other = Some("https://other.example");
        let read = json!({"observations": [], "elements": [
            area(1, None, "https://shop.example/login", shop),
            area(2, Some(1), "moz-extension://0f1e/menu.html", None),
            button(3, 2, None),
            area(4, Some(1), "data:text/html,1Password", None),
            button(5, 4, None),
            area(6, Some(1), "https://other.example/ad", other),
            area(7, Some(6), "chrome-extension://abcd/menu.html", None),
            button(8, 7, None),
            area(9, None, "safari-web-extension://AB-CD/menu.html", None),
            button(10, 9, None),
            area(11, Some(1), "chrome-extension://abcd/outer.html", None),
            area(12, Some(11), "chrome-extension://abcd/inner.html", None),
            button(13, 12, None),
        ]});
        let allowed = |at: usize| {
            site_allowed(&read, &[Some(&read["elements"][at - 1])], &sites, false)
        };
        assert!(allowed(3), "an extension frame in a listed page");
        assert!(allowed(13), "an extension frame inside another");
        assert!(!allowed(5), "a frame the page made itself");
        assert!(!allowed(8), "an extension frame in an unlisted frame");
        assert!(!allowed(10), "an extension page with no page around it");
        assert!(!site_allowed(&read, &[Some(&read["elements"][2])], &Sites::default(), false));
    }
}
