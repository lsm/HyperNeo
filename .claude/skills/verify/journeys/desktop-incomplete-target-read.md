# Explain an incomplete target read

Use the embedded Desktop host on macOS with Finder running. Build the host
fixture as in [Desktop driver private channel](desktop-driver-private-channel.md).
The fake driver shows a Continue button in the worker's initial read and omits
it from the host's truncated verification read.

```sh
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_a_click_whose_target_is_missing_from_a_truncated_read_explains_the_refusal
```

Expect exit zero and `incomplete=explained missing=refused driver_clicks=0`.
The incomplete read tells the worker to get a fresh token and ask the human
to press the control if the retry fails. A complete read with no matching
control still returns `target_unverified`.

Then run `WorkerDrivers.test_a_control_deep_in_a_long_page_is_found_and_checked`.
Its controls sit past the usual 600-element read, so the host reads up to
50,000 elements to find them. Expect
`deep=sent pay=card secure=refused cut=sent confirm=refused`. When even that read
is cut, a found control is still sent unless the rest of the page decides whether
it pays, such as Confirm: that is refused as `target_read_incomplete`.

For a live check, use a signed Desktop build and a disposable browser window.
Create a local page with thousands of accessible buttons followed in DOM
order by a fixed-position Continue button. Let Continue increment a counter
on the page. Read it with `query: "Continue"` and a large element budget, then
send a named click using the returned element token. With 2,000 buttons the
click must be sent and the counter must read one. When the page takes more than
three seconds to read, the host's read stops before Continue: expect `target_read_incomplete` with
`dispatched: false` and an unchanged counter.
