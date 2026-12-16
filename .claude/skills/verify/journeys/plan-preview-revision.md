# Design preview revision checks

Use a fresh absolute evidence directory and the isolated GitHub fixture.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-daemon-merge-sweep.ts plan-signoff preview-worker
```

With 20,000 archived sessions, the first direct lookup of a todo's pull
requests during preview capture incurs a modeled 350 ms delay. Compare
`elapsedMs` before and after. Require zero direct reads, a Markdown preview,
and exit code 0. The [sign-off journey](one-card-plan-signoff.md) then checks
the preview bytes and the new head after a revision.
