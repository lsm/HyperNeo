# Check withdrawal of a button-only card

Run the [home proposal journey](home-proposal-ask.md). With the coding pack
enabled, Neo attempts to retire the pending confirmation. Require
human_decision_required and check that the card stays open. An ordinary reply card on the same ask must retire successfully.

Compare policy.json before and after. The first direct approval or home
proposal read incurs a modeled 350 ms delay. Require zero policyReads and
exit code 0.
