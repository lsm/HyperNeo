# Tools after retiring the skill setter

Build web for each revision. Run `session-tool-activation.ts --show-panel-before`
on the baseline and `--show-panel` on the updated source through `proof-run.sh`.
Only the verification helper needs to be shared across both revisions. Pair the
browser using the one-time fixture in the run's `browser-pair.json`. Send the
fixture URL's origin to its `/pair` endpoint in the isolated browser context.
Keep the fixture outside the evidence directory.

Open Chat actions → Tools and expand Advanced settings. Check that the sole
skill picker uses Use here and that the System Prompt and Setting Sources
controls are still available. Capture the initial panel in both builds.

- Choose Browser. Check the attached tool count and the observed
  `mcp__<saved-alias>__navigate` name. Capture the attached panel in both builds,
  then stop using Browser and check that the observed name disappears.
- Choose Guide and verify the restart disclosure. Change the Claude Code
  Preset in Advanced settings, save, then reload the page. Reopen Tools and
  verify both the preset and Guide's saved choice survived.

Close the owned browser context and signal the helper PID with SIGUSR1.
Require wrapper exit zero and `resourcesStopped: true` for both runs, plus
`panelVerified: true` after the removal. The fixture uses a scripted SDK and
synthetic tools. Run the [session RPC proof](legacy-session-tools.md) for saved
legacy data, definition removal and restart behavior.
