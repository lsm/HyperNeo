# Voice save compare-and-set

Build the web bundle and follow the shared isolation and resource rules. Set
`VERIFY_BROWSER` and `NODE_PATH` to an installed headless Chromium and Playwright,
then run `bash .claude/skills/verify/voice-save-compare-and-set.sh <evidence-directory>`.

The journey seeds synthetic voice settings with a legacy key in an isolated
daemon and opens the voice page. It holds back the page's `state.settings` push
while another writer changes the voice over RPC, so the form keeps a stale
draft. The human then edits the speech voice.

It passes when:

- the first save is refused with `voice_changed_since_edit`;
- the retry carries the fresh baseline;
- after a reload the other writer's values, the edit and the legacy key all stand;
- a later edit from a fresh form lands on its first save.

The shell removes the daemon and disposable data. A push that lands after the
reload can reset a typed draft, so the journey waits before its second edit.
