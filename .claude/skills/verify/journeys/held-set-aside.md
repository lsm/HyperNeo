# A held card stays findable from the Work button

Use the pinned runtime and isolated daemon setup in ../SKILL.md. Build the web
bundle at the checked-out head, then run:

```sh
VERIFY_BROWSER=<chromium> VERIFY_PLAYWRIGHT=<playwright-package> VERIFY_MOCK_PORT=29347 \
  bash .claude/skills/verify/with-run.sh bash .claude/skills/verify/held-set-aside.sh \
  29346 <absolute-evidence-directory>
```

The seed has one held card and nothing waiting on the human. At a 600px width
the Work button must carry a muted count badge and the label "Your work, 1 on
hold". Before the fix it has no badge and the run exits 1. After, it exits 0:
the button opens the Inbox, On hold 1 lists the card, Take back returns it to
Waiting on you 1. Both themes save `held-set-aside-*.png` and
`held-set-aside-taken-back-*.png`.
