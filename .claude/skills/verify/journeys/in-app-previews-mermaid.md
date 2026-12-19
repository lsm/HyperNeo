# Mermaid in artifact previews

Build the web app from the tree under verification. Use the pinned Bun,
Playwright in `NODE_PATH`, and an installed headless Chromium in
`VERIFY_BROWSER`. On macOS run the resource check before the build and proof.
Set `VERIFY_EVIDENCE` to an absolute, fresh evidence directory.

```bash
(cd packages/web && bun run build)
export VERIFY_PORT=19396 VERIFY_MOCK_PORT=19395
.claude/skills/verify/with-run.sh bash -eu -c '
  RUN=$(cd "$RUN" && pwd -P)
  mkdir -p "$RUN/home" "$RUN/evidence"
  finish() {
    code=$?
    trap - EXIT
    .claude/skills/verify/stop.sh "$RUN" || code=1
    printf "exitCode=%s\n" "$code" > "$RUN/evidence/status.txt"
    if ! cp -R "$RUN/evidence" "$VERIFY_EVIDENCE"; then
      touch "$RUN/.preserve-run"
      exit 74
    fi
    exit "$code"
  }
  trap finish EXIT
  trap "exit 130" INT
  trap "exit 143" TERM
  probe() {
    env -i HOME="$RUN/home" PATH="$PATH" TMPDIR="$RUN" NODE_ENV=test \
      HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$VERIFY_PORT" \
      NODE_PATH="$NODE_PATH" VERIFY_BROWSER="${VERIFY_BROWSER:-}" \
      VERIFY_BROWSER_WS="${VERIFY_BROWSER_WS:-}" \
      node .claude/skills/verify/preview-mermaid-web.mjs "$1" "$RUN" "$VERIFY_PORT"
  }
  probe seed
  .claude/skills/verify/launch.sh "$VERIFY_PORT" "$RUN"
  probe web
'
```

The helper registers a synthetic Markdown artifact and pairs a fresh browser.
If the proof host's headless compositor cannot paint, set `VERIFY_BROWSER_WS`
to a loopback-only Playwright server on an owned browser host and forward the
same daemon loopback port to it. Use matching Playwright versions.
At desktop and phone widths it opens the real Preview, observes the diagram in
an opaque sandbox, and verifies Source still shows the original document.
At desktop width, hide the preview before Markdown mounts and reveal it after
the render deadline. The diagram must appear when the panel becomes visible.
Image, video, and video poster labels use synthetic relative paths. Each still
draws its diagram, with no media element, CSP refusal or intercepted request.
A label between `$$` delimiters is drawn as math. Invalid and over-limit diagrams also stay as source. Inspect both screenshots
and `mermaid-preview.json` before attaching evidence.
