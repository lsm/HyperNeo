# Verify the design link in worker instructions

Run the [design preview journey](plan-preview-revision.md) with 20,000 archived
sessions. Compare briefMs before and after with a modeled 350 ms delay on the
first direct pull request lookup. Require zero direct reads and the exact
design URL and revision in the brief.

Check that the breakdown worker and checker both receive the design link
and that the sign-off journey exits successfully.
