# Desktop-control model list at worker start

A desktop worker started without a named model takes the first model in the
`desktopControlModels` setting that can see screenshots, use tools and run
now. The worker keeps that ordered list in its metadata.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/desktop-model-list.ts
```

The runner starts an isolated in-process daemon on a random port with its own
HOME and database and no provider keys. It creates three custom endpoint rows
through `providers.create` on one loopback model server: `eyes-off` (OpenAI Chat,
no Vision), `desk-first` and `desk-second` (Anthropic Messages). It checks that
global settings still list zero custom endpoints and saves the list in order
through `settings.global.update`. The daemon's session manager creates a desktop
worker with no explicit model or provider, then `message.send` starts its turn.
The `models.list` response also records eligibility for all three models.

Pass prints `desktop model list start PASS`,
`desktop model list overload PASS` and `desktop model list exhausted PASS`:

- `desktop-model-list-start.json`: template `worker.desktop`, model
  `desk-first`, effort `think8k` from the list, a chain of `desk-first` then
  `desk-second`, and one turn received by the model server for `desk-first`;
- `desktop-model-list-recovered.json`: with the model server answering 529
  for `desk-first`, a new desktop session starts there and, once the SDK stops
  retrying (about three minutes), the worker moves to `desk-second` with no
  `modelLimits` recorded;
- `desktop-model-list-refused.json`: with only `eyes-off` listed, the next
  desktop session creation is refused with an error naming the desktop-control
  model list, creates no worker and sends nothing to `eyes-off`.

Negative control: with the lifecycle change reverted the first assertion fails,
because the worker starts on the general default instead of the list. With the
watchdog's `desktopChain` dependency returning null the overload assertion
fails, because the worker stays on `desk-first`. Without provider-row eligibility,
the initial desktop session is refused even though both Messages models are
registered. `desktop-model-list-admission.json` records that outcome.

Not covered: a thrown 5xx that is not 529 or 503, and reuse of an idle
desktop worker; unit tests cover both.
