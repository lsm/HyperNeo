# Compaction counts in the phone-width session view

Build the web bundle and follow the isolated setup in ../SKILL.md. Seed a fresh
run with `neo-compaction-card-seed.ts` under `NODE_ENV=test` and
`HOME="$RUN/home"`. Launch the daemon with `launch.sh "$PORT" "$RUN"` on a free
port other than 8399. Require doctor to report usable.

With Playwright and its Chromium executable configured, run
`node .claude/skills/verify/neo-compaction-card-web.mjs "$PORT" "$RUN"`. The
legacy session card must show separately labeled before, after and current
window counts and expand on click. Keep `compact-card.json` and
`compact-card-phone.png`. Stop the owned run with `stop.sh`.

Run [the pending model switch journey](neo-model-thinking-while-busy.md) and
[the fallback journey](fallback-query-wait.md) with `--compact` to verify the
preceding steps with an isolated daemon. These fixtures require no real quota
or account.
