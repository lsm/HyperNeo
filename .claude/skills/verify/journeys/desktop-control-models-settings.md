## Desktop control models in web Settings

Build the web UI with `bun run --cwd packages/web build`, then run:

```bash
VERIFY_MOCK_PORT=<mock-port> VERIFY_SETTINGS_PROOF=desktop-control-models-settings.mjs \
  NODE_PATH=<directory-containing-playwright> \
  bash .claude/skills/verify/default-thinking-settings.sh "$RUN" <daemon-port> <mock-port>
```

Use a fresh absolute synthetic run directory and two free ports other than 8399.
Set `VERIFY_BROWSER` when Playwright's own browser is not downloaded.

Against a real isolated daemon with an Anthropic fixture and two custom
endpoints (`desk-node` on Anthropic Messages, `eyes-off` on OpenAI Chat), it
checks:

- `models.list` marks the Anthropic models and `desk-node` with
  `desktopControlEligible: true` and `eyes-off` with `false`.
- Settings > Advanced shows Desktop Control Models between Default Fallback
  Chain and Model-Specific Overrides, with the empty-state text, and opening
  the page writes nothing.
- The Add picker hides `eyes-off`, shows `desk-node` disabled while it is
  unavailable, and excludes models already in the list.
- Add, move down, a row thinking level and remove each write only
  `desktopControlModels`; removing the last row saves `[]`.
- The server saves the row level as `medium`. After reload at 1280px and 390px the order and level persist and the card fits.

Pass prints `desktop control models settings PASS writes=6 screenshots=4 final=[]`.

Evidence: `evidence/desktop-control-models-settings.json` and
`evidence/desktop-models-{empty-1280,picker-1280,list-1280,list-390}.png`.

How a new desktop worker uses the saved list, and that a running worker keeps
its chain snapshot, is covered by `desktop-model-list.md`; this change does not
touch that runtime path.
