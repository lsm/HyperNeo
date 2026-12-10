# Finished Neo clones and nightly reviews leave the sidebar

Build web for the current checkout, then use the isolation in
[Verify HyperNeo](../SKILL.md). Set `VERIFY_BROWSER` for an installed Chromium and
`PLAYWRIGHT_NODE_PATH` for a non-default Playwright install.

```sh
bash .claude/skills/verify/neo-ended-children-sidebar.sh /absolute/evidence-directory
```

The helper seeds a root Neo with two clones and a nightly review left `ended`, plus an
ended goal session, on a running isolated daemon. The sidebar unfolds them as "Neo 2",
"Neo 3" and "Neo nightly review". It restarts the daemon and checks that they are gone,
that Neo has nothing to unfold and that the goal session is still listed.

Check the exit code, `sidebar-ended.png`, `sidebar-archived.png` and `statuses.txt`.
The rows are synthetic; `neo-nightly-child.md` and `neo-attention-sweep.md` cover
archiving when a child ends.
