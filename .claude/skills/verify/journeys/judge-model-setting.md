## Judge model setting

Build the web UI, then run `default-thinking-settings.sh` with
`VERIFY_SETTINGS_PROOF=judge-model-setting.mjs`, a fresh isolated run directory,
and free daemon and mock ports. Set `NODE_PATH` and `VERIFY_BROWSER` as needed.

The browser opens Settings, selects a judge model, reloads, clears it and reloads
again. The public settings snapshot must contain the selected provider and model,
then omit the field after Clear. The screenshot is `evidence/judge-model-after.png`.
