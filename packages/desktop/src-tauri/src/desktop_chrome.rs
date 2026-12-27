use super::Event;
use objc2::rc::{autoreleasepool, Retained};
use objc2_foundation::{NSAppleEventDescriptor as Desc, NSAppleEventSendOptions, NSString};
use serde_json::Value;
use std::time::{Duration, Instant};

type Item = Retained<Desc>;
type Code = &'static [u8; 4];

fn code(key: Code) -> u32 {
    u32::from_be_bytes(*key)
}

fn kind(key: Code) -> Item {
    Desc::descriptorWithTypeCode(code(key))
}

fn text(value: &str) -> Item {
    Desc::descriptorWithString(&NSString::from_str(value))
}

fn object(class: Code, container: &Desc, form: Code, key: &Desc) -> Result<Item, Event> {
    let spec = Desc::recordDescriptor();
    spec.setDescriptor_forKeyword(&kind(class), code(b"want"));
    spec.setDescriptor_forKeyword(container, code(b"from"));
    spec.setDescriptor_forKeyword(&Desc::descriptorWithEnumCode(code(form)), code(b"form"));
    spec.setDescriptor_forKeyword(key, code(b"seld"));
    spec.coerceToDescriptorType(code(b"obj "))
        .ok_or(Event::Failed)
}

// Keep both predicates inside the close event so a moved tab cannot be closed.
fn matching(class: Code, container: &Desc, property: Code, value: &str) -> Result<Item, Event> {
    let each = Desc::descriptorWithDescriptorType_data(code(b"exmn"), None).ok_or(Event::Failed)?;
    let field = object(b"prop", &each, b"prop", &kind(property))?;
    let comparison = Desc::recordDescriptor();
    comparison.setDescriptor_forKeyword(&field, code(b"obj1"));
    comparison
        .setDescriptor_forKeyword(&Desc::descriptorWithEnumCode(code(b"=   ")), code(b"relo"));
    comparison.setDescriptor_forKeyword(&text(value), code(b"obj2"));
    let test = comparison
        .coerceToDescriptorType(code(b"cmpd"))
        .ok_or(Event::Failed)?;
    object(class, container, b"test", &test)
}

const EVENT_TIMEOUT: isize = -1712;
const AUTOMATION_DENIED: isize = -1743;

#[derive(Debug)]
enum SendError {
    Status(isize),
    Deadline,
    MissingReply,
}

impl From<SendError> for Event {
    fn from(error: SendError) -> Self {
        match error {
            SendError::Status(AUTOMATION_DENIED) => Event::Denied,
            _ => Event::Failed,
        }
    }
}

fn deliver(event: &Desc, deadline: Instant) -> Result<Item, SendError> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or(SendError::Deadline)?;
    #[cfg(test)]
    if !super::super::delivery::live_proof() {
        return fixture::reply(event).ok_or(SendError::MissingReply)?;
    }
    let reply = event
        .sendEventWithOptions_timeout_error(
            if event.eventID() == code(b"crel") {
                NSAppleEventSendOptions::DefaultOptions
            } else {
                NSAppleEventSendOptions::WaitForReply | NSAppleEventSendOptions::NeverInteract
            },
            remaining.as_secs_f64(),
        )
        .map_err(|e| SendError::Status(e.code()))?;
    if let Some(status) = reply.paramDescriptorForKeyword(code(b"errn")) {
        let status = status.int32Value();
        if status != 0 {
            return Err(SendError::Status(status as isize));
        }
    }
    Ok(reply)
}

fn authorized(target: &Desc) -> bool {
    #[cfg(test)]
    if !super::super::delivery::live_proof() {
        return true;
    }
    extern "C" {
        fn AEDeterminePermissionToAutomateTarget(
            target: *const std::ffi::c_void,
            class: u32,
            id: u32,
            ask: u8,
        ) -> i32;
    }
    unsafe {
        let address = target.aeDesc().cast();
        AEDeterminePermissionToAutomateTarget(address, code(b"****"), code(b"****"), 0) == 0
    }
}

fn query(target: &Desc, action: Code, spec: &Desc, deadline: Instant) -> Result<Item, Event> {
    let query = Desc::appleEventWithEventClass_eventID_targetDescriptor_returnID_transactionID(
        code(b"core"),
        code(action),
        Some(target),
        -1,
        0,
    );
    query.setParamDescriptor_forKeyword(spec, code(b"----"));
    deliver(&query, deadline)?
        .paramDescriptorForKeyword(code(b"----"))
        .ok_or(Event::Failed)
}

fn exists(target: &Desc, spec: &Desc, deadline: Instant) -> Result<bool, Event> {
    let answer = query(target, b"doex", spec, deadline)?;
    if answer.descriptorType() != code(b"bool") {
        return Err(Event::Failed);
    }
    Ok(answer.booleanValue() != 0)
}

fn anywhere(target: &Desc, id: &str, deadline: Instant) -> Result<bool, Event> {
    // AppleEvent enum data is a native-order OSType, so to_ne_bytes is correct here.
    let ordinal = objc2_foundation::NSData::with_bytes(&code(b"all ").to_ne_bytes());
    let every = Desc::descriptorWithDescriptorType_data(code(b"abso"), Some(&ordinal))
        .ok_or(Event::Failed)?;
    // "every window" is form formAbsolutePosition (indx) keyed by a typeAbsoluteOrdinal (abso) of kAEAll.
    let all = object(b"cwin", &Desc::nullDescriptor(), b"indx", &every)?;
    let tab = matching(b"CrTb", &all, b"ID  ", id)?;
    exists(target, &tab, deadline)
}

fn tab_id(record: &super::Opened) -> String {
    record
        .tab
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| record.tab.to_string())
}

pub(super) fn present(record: &super::Opened) -> Result<bool, Event> {
    tokio::task::block_in_place(|| {
        autoreleasepool(|_| {
            let target = Desc::descriptorWithProcessIdentifier(record.pid);
            if !authorized(&target) {
                return Err(Event::Denied);
            }
            let id = tab_id(record);
            let windows = matching(b"cwin", &Desc::nullDescriptor(), b"GNam", &record.token)?;
            let tabs = matching(b"CrTb", &windows, b"ID  ", &id)?;
            let deadline = Instant::now() + Duration::from_secs(2);
            if exists(&target, &tabs, deadline)? {
                return Ok(true);
            }
            if anywhere(&target, &id, deadline)? {
                return Err(Event::Failed);
            }
            Ok(false)
        })
    })
}

pub(super) fn missing(record: &super::Opened) -> bool {
    #[cfg(test)]
    if !super::super::delivery::live_proof() {
        return record.token == "hn-gone";
    }
    if super::super::target::recorded_window(record, None)["value"]["bundle_id"]
        != "com.google.Chrome"
    {
        return false;
    }
    tokio::task::block_in_place(|| {
        autoreleasepool(|_| {
            let target = Desc::descriptorWithProcessIdentifier(record.pid);
            let Ok(windows) = matching(b"cwin", &Desc::nullDescriptor(), b"GNam", &record.token)
            else {
                return false;
            };
            let deadline = Instant::now() + Duration::from_secs(2);
            authorized(&target)
                && query(&target, b"getd", &windows, deadline)
                    .is_ok_and(|list| list.descriptorType() == code(b"list") && list.numberOfItems() == 0)
                && anywhere(&target, &tab_id(record), deadline) == Ok(false)
        })
    })
}

// Chrome.sdef defines cwin (window), GNam (given name), CrTb (tab) and ID (tab ID).
fn run(pid: i32, name: &str, tab: Option<Value>, url: Option<&str>) -> Result<String, Event> {
    let started = Instant::now();
    let deadline = started + Duration::from_secs(15);
    let target = Desc::descriptorWithProcessIdentifier(pid);
    let command = |id| {
        Desc::appleEventWithEventClass_eventID_targetDescriptor_returnID_transactionID(
            code(b"core"),
            code(id),
            Some(&target),
            -1,
            0,
        )
    };
    if let Some(tab) = tab {
        let id = match tab {
            Value::String(s) if !s.is_empty() => s,
            Value::Number(n) => n.to_string(),
            _ => return Err(Event::Failed),
        };
        let windows = matching(b"cwin", &Desc::nullDescriptor(), b"GNam", name)?;
        let tabs = matching(b"CrTb", &windows, b"ID  ", &id)?;
        if !authorized(&target) {
            return Err(Event::Failed);
        }
        let close = command(b"clos");
        close.setParamDescriptor_forKeyword(&tabs, code(b"----"));
        deliver(&close, deadline)?;
        if anywhere(&target, &id, deadline)? {
            return Err(Event::Failed);
        }
        return Ok(String::new());
    }
    let failed = |stage, error| {
        let code = match error {
            SendError::Status(EVENT_TIMEOUT) | SendError::Deadline => "open_tab_timeout",
            SendError::Status(AUTOMATION_DENIED) => "automation_not_allowed",
            _ => "open_tab_failed",
        };
        let os_status = match error {
            SendError::Status(status) => Some(status),
            _ => None,
        };
        Event::OpenFailed {
            code,
            stage,
            os_status,
            elapsed_ms: started.elapsed().as_millis() as u64,
        }
    };
    let create = command(b"crel");
    let properties = Desc::recordDescriptor();
    properties.setDescriptor_forKeyword(&text(name), code(b"GNam"));
    create.setParamDescriptor_forKeyword(&kind(b"cwin"), code(b"kocl"));
    create.setParamDescriptor_forKeyword(&properties, code(b"prdt"));
    let window = deliver(&create, deadline)
        .map_err(|error| failed("create_window", error))?
        .paramDescriptorForKeyword(code(b"----"))
        .ok_or_else(|| failed("create_window", SendError::MissingReply))?;
    let first = object(b"CrTb", &window, b"indx", &Desc::descriptorWithInt32(1))
        .map_err(|_| failed("read_tab_id", SendError::MissingReply))?;
    let id = object(b"prop", &first, b"prop", &kind(b"ID  "))
        .map_err(|_| failed("read_tab_id", SendError::MissingReply))?;
    let get = command(b"getd");
    get.setParamDescriptor_forKeyword(&id, code(b"----"));
    let value = deliver(&get, deadline)
        .map_err(|error| failed("read_tab_id", error))?
        .paramDescriptorForKeyword(code(b"----"))
        .and_then(|value| value.stringValue())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| failed("read_tab_id", SendError::MissingReply))?;
    if let Some(url) = url {
        let set = command(b"setd");
        let address = object(b"prop", &first, b"prop", &kind(b"URL "))?;
        set.setParamDescriptor_forKeyword(&address, code(b"----"));
        set.setParamDescriptor_forKeyword(&text(url), code(b"data"));
        // The window exists either way and must be recorded, so the worker checks the page itself.
        if let Err(event) = deliver(&set, deadline) {
            log::warn!("Chrome did not take the address: {event:?}");
        }
    }
    Ok(value.to_string())
}

pub(super) fn send(pid: i32, name: &str, tab: Option<Value>, url: Option<&str>) -> Event {
    // Shutdown awaits the worker slot. Keep the event and its bookkeeping in the
    // same poll so cancellation cannot drop that slot while Chrome is replying.
    tokio::task::block_in_place(|| autoreleasepool(|_| run(pid, name, tab, url)))
        .map_or_else(|e| e, Event::Done)
}

#[cfg(test)]
mod fixture {
    use super::*;
    use serde_json::json;
    use std::{collections::BTreeMap, fs, io::Write, path::PathBuf};

    fn predicate(spec: &Desc, class: Code, field: Code) -> Option<String> {
        assert_eq!(
            spec.descriptorForKeyword(code(b"want"))?.typeCodeValue(),
            code(class)
        );
        assert_eq!(
            spec.descriptorForKeyword(code(b"form"))?.enumCodeValue(),
            code(b"test")
        );
        let test = spec.descriptorForKeyword(code(b"seld"))?;
        assert_eq!(
            test.descriptorForKeyword(code(b"relo"))?.enumCodeValue(),
            code(b"=   ")
        );
        let property = test.descriptorForKeyword(code(b"obj1"))?;
        assert_eq!(
            property
                .descriptorForKeyword(code(b"seld"))?
                .typeCodeValue(),
            code(field)
        );
        let operand = test.descriptorForKeyword(code(b"obj2"))?;
        assert_eq!(operand.descriptorType(), text("").descriptorType());
        Some(operand.stringValue()?.to_string())
    }

    #[test]
    fn only_an_automation_denial_reports_denied() {
        assert_eq!(Event::from(SendError::Status(-1743)), Event::Denied);
        assert_eq!(Event::from(SendError::Status(-1719)), Event::Failed);
    }

    #[test]
    fn a_missing_tab_id_never_becomes_a_close_request() {
        assert_eq!(
            run(4242, "hn-00ff", Some(Value::Null), None),
            Err(Event::Failed)
        );
        assert_eq!(
            run(4242, "hn-00ff", Some(json!("")), None),
            Err(Event::Failed)
        );
    }

    pub(super) fn reply(event: &Desc) -> Option<Result<Item, SendError>> {
        let windows = PathBuf::from(std::env::var_os("FIXTURE_CHROME_WINDOWS")?);
        let address = event.attributeDescriptorForKeyword(code(b"addr"))?;
        let pid = i32::from_ne_bytes(address.data().to_vec().try_into().ok()?);
        let sender = std::process::id();
        let reply = Desc::appleEventWithEventClass_eventID_targetDescriptor_returnID_transactionID(
            code(b"aevt"),
            code(b"ansr"),
            Some(&Desc::currentProcessDescriptor()),
            -1,
            0,
        );
        let entry = match &event.eventID().to_be_bytes() {
            b"crel" => {
                let props = event.paramDescriptorForKeyword(code(b"prdt"))?;
                let token = props
                    .descriptorForKeyword(code(b"GNam"))?
                    .stringValue()?
                    .to_string();
                let mut listing: BTreeMap<String, Vec<u32>> =
                    serde_json::from_slice(&fs::read(&windows).ok()?).ok()?;
                let ids = listing.remove("new")?;
                listing.insert(token.clone(), ids);
                fs::write(&windows, serde_json::to_vec(&listing).ok()?).ok()?;
                reply.setParamDescriptor_forKeyword(&text("created"), code(b"----"));
                json!([sender, pid, "crel", token])
            }
            b"getd" => {
                let field = event.paramDescriptorForKeyword(code(b"----"))?;
                let tab = field.descriptorForKeyword(code(b"from"))?;
                assert_eq!(tab.descriptorForKeyword(code(b"seld"))?.int32Value(), 1);
                assert_eq!(
                    tab.descriptorForKeyword(code(b"from"))?
                        .stringValue()?
                        .to_string(),
                    "created"
                );
                let id = field.descriptorForKeyword(code(b"seld"))?.typeCodeValue();
                reply.setParamDescriptor_forKeyword(&Desc::descriptorWithInt32(123), code(b"----"));
                json!([
                    sender,
                    pid,
                    "getd",
                    String::from_utf8(id.to_be_bytes().to_vec()).ok()?
                ])
            }
            b"doex" => {
                let tabs = event.paramDescriptorForKeyword(code(b"----"))?;
                let parent = tabs.descriptorForKeyword(code(b"from"))?;
                let named =
                    parent.descriptorForKeyword(code(b"form"))?.enumCodeValue() == code(b"test");
                let id = predicate(&tabs, b"CrTb", b"ID  ")?;
                let present = if named {
                    !matches!(id.as_str(), "99" | "77")
                } else {
                    matches!(id.as_str(), "88" | "77")
                };
                reply.setParamDescriptor_forKeyword(
                    &Desc::descriptorWithBoolean(present.into()),
                    code(b"----"),
                );
                return Some(Ok(reply));
            }
            b"setd" => {
                let field = event.paramDescriptorForKeyword(code(b"----"))?;
                let id = field.descriptorForKeyword(code(b"seld"))?.typeCodeValue();
                let value = event.paramDescriptorForKeyword(code(b"data"))?;
                json!([
                    sender,
                    pid,
                    "setd",
                    String::from_utf8(id.to_be_bytes().to_vec()).ok()?,
                    value.stringValue()?.to_string()
                ])
            }
            b"clos" => {
                let tabs = event.paramDescriptorForKeyword(code(b"----"))?;
                let parent = tabs.descriptorForKeyword(code(b"from"))?;
                let token = predicate(&parent, b"cwin", b"GNam")?;
                let tab = predicate(&tabs, b"CrTb", b"ID  ")?;
                json!([sender, pid, "clos", token, tab])
            }
            _ => return None,
        };
        let mut events = fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(windows.with_file_name("chrome-events.jsonl"))
            .ok()?;
        writeln!(events, "{entry}").ok()?;
        let gate = windows.with_file_name("chrome-gate");
        if entry[2] != "getd" && gate.exists() {
            use std::{io::Read, os::unix::net::UnixStream};
            let mut stream = UnixStream::connect(gate).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            stream.read_exact(&mut [0]).unwrap();
        }
        if let Ok(errors) = fs::read(windows.with_file_name("chrome-errors.json")) {
            let errors: BTreeMap<String, i32> = serde_json::from_slice(&errors).unwrap();
            if let Some(status) = errors.get(entry[2].as_str().unwrap()) {
                return Some(Err(SendError::Status(*status as isize)));
            }
        }
        Some(match entry[3].as_str() {
            Some("hn-denied") => Err(SendError::Status(-1743)),
            Some("hn-failed") => Err(SendError::Status(-1719)),
            _ => Ok(reply),
        })
    }
}
