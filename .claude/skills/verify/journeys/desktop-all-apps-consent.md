# Desktop all-apps consent

The first app prompt makes "Allow all non-sensitive apps" the default (Return)
button, with "Only this app" and "Don't Allow" beside it. The setup window has
"Revoke all app access", which deletes the wildcard grant.

```bash
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
  --bin desktop-driver-fixture -- --cfg test
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  -k dialog -k allow_all
```

Pass means five tests report `OK`, with `dialog_buttons` showing the wildcard
button first. Revoking and the real prompt need a signed host and an attended
click: open Set up desktop control, press the revoke button, then trigger a
prompt and confirm it asks again.
