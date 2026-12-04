# Desktop-control model list at worker start

A Neo todo with `desktopApps` starts a new desktop worker on the first model in
`desktopControlModels` that can see screenshots, use tools and run now. The
worker keeps that ordered list in its metadata. An empty list uses the session
default.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/desktop-model-list.ts
```

The runner starts an isolated in-process daemon on a random port with its own
HOME and database and no provider keys. It adds three custom endpoints on one
loopback model server: `eyes-off` (OpenAI Chat), `desk-first` and
`desk-second` (Anthropic Messages). It saves the list in that order through
`settings.global.update`. Neo then proposes a desktop todo, the human door
answers its card, and the todo starts. The first todo supplies an explicit
provider, model and effort. The following todos omit all three.

Pass prints `desktop model list start PASS`, `desktop model list empty PASS`,
`desktop model list overload PASS` and `desktop model list exhausted PASS`:

- `desktop-model-list-start.json`: template `worker.desktop`, model
  `desk-first`, effort `think8k` from the list, a chain of `desk-first` then
  `desk-second`, and one turn received by the model server for `desk-first`
  despite the target naming `desk-second`;
- `desktop-model-list-default.json`: with the list cleared and the target
  omitted, a fresh desktop worker runs the session default and has no saved
  desktop model chain;
- `desktop-model-list-recovered.json`: with the model server answering 529
  for `desk-first`, a new desktop todo starts there and, once the SDK stops
  retrying (about three minutes), the worker moves to `desk-second` with no
  `modelLimits` recorded;
- `desktop-model-list-refused.json`: with only `eyes-off` listed, the next
  desktop todo is blocked with `unsupported_model` naming the desktop-control
  model list, binds no worker and sends nothing to `eyes-off`.

Negative control: allowing the pinned identity through makes the first assertion
fail because the worker starts on `desk-second`. With the
watchdog's `desktopChain` dependency returning null the overload assertion
fails, because the worker stays on `desk-first`.

The model server is synthetic. The journey does not drive Calculator or test a
production provider.
