# Visible-models curation saves from provider settings

Build the web bundle and follow the shared isolation and resource rules. Set
`VERIFY_BROWSER` and `NODE_PATH` to an installed headless Chromium and Playwright,
then run `bash .claude/skills/verify/visible-models-curation.sh <evidence-directory>`.

The journey seeds a provider with three curated models in an isolated daemon,
unchecks one in the Visible models panel and saves, then reads the stored
`configJson` over RPC: two models remain with their names. It then unchecks the
rest, dismisses the empty-selection confirm (nothing changes) and accepts it
(an empty list is stored). Two screenshots land in the evidence directory. The
64 KiB size refusal is covered by unit tests, not this journey.
