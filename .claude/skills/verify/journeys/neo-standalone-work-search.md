# Work search opens standalone questions

Follow SKILL.md for the pinned Bun, resource check, web build and browser
dependency paths. Run the standalone corpus on the real isolated daemon and
built web app:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-work-search.ts standalone-after "$READY"
```

The runner opens disposable desktop and touch browser contexts. Searching for
the orchard preference opens an actionable card in the inbox. Searching for
`Amber cipher`, whose words only appear in an answer, opens a read-only
card with that answer. The runner finds a third question, retires it in the
synthetic fixture without refreshing the search, and selects the existing
hit. The read-only card must show the retirement reason and no answer button.
An attached result still opens the matter and shows its Matter actions.

Require wrapper exit zero, review the screenshots and `browser.json`, and
confirm that the daemon and preview stopped and their synthetic data was
removed. The `standalone-before` phase against the earlier web build records
the missing result at both widths.
