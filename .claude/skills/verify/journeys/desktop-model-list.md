# Desktop-control model list at worker start

A Neo todo with `desktopApps` starts a new desktop worker on the first model in
`desktopControlModels` that can see screenshots, use tools and run now. The
worker keeps that ordered list in its metadata. An empty list uses the session
default.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/desktop-model-list.ts \
  --eligibility-only
```

The runner starts an isolated in-process daemon on a random port with its own
HOME and database and no provider keys. It uses `providers.create` to register
three custom endpoint rows on one loopback model server: `eyes-off` (OpenAI
Chat), `desk-first` and `desk-second` (Anthropic Messages). Global settings list
zero custom endpoints. It saves the desktop model list in order through
`settings.global.update`. Neo then proposes a desktop todo, the human door
answers its card, and the todo starts. The first todo supplies an explicit
provider, model and effort. The following todos omit all three.

Pass prints `desktop model list start PASS`, `desktop model list empty PASS`,
and `desktop model list exhausted PASS`:

- `desktop-model-list-start.json`: template `worker.desktop`, model
  `desk-first`, effort `think8k` from the list, a chain of `desk-first` then
  `desk-second`, and one turn received by the model server for `desk-first`
  despite the target naming `desk-second`;
- `desktop-model-list-default.json`: with the list cleared and the target
  omitted, a fresh desktop worker runs the session default and has no saved
  desktop model chain;
- `desktop-model-list-refused.json`: with only `eyes-off` listed, the next
  desktop todo is blocked with `unsupported_model` naming the desktop-control
  model list, binds no worker and sends nothing to `eyes-off`.

`desktop-model-list-admission.json` records catalog eligibility and whether the
first todo bound a worker. Without provider-row eligibility, both Messages
models are ineligible and the todo cannot bind a worker.

Omit `--eligibility-only` to also exercise 529 recovery. After SDK retries,
the worker should move from `desk-first` to `desk-second` without recording a
model limit. Pass prints `desktop model list overload PASS` and saves
`desktop-model-list-recovered.json`.

Negative control: allowing the pinned identity through makes the first assertion
fail because the worker starts on `desk-second`. With the
watchdog's `desktopChain` dependency returning null the overload assertion
fails, because the worker stays on `desk-first`.

The model server is synthetic. The journey does not drive Calculator or test a
production provider.

## Thinking levels at settings save

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/desktop-model-list.ts \
  --settings-only
```

The helper saves `think16k` and `medium` through the live settings RPC. Both entries are saved as `medium`. A
subsequent save with `bogus` is refused with the field, value and supported
levels, and the prior list stays saved. The helper then seeds `medium` in the
synthetic DB and creates a desktop worker through the session lifecycle. The
worker is assigned Medium without a warning.

Pass prints `desktop thinking save PASS` and `desktop thinking legacy PASS`.
The RPC refusal and saved rows are in `desktop-thinking-save.json`. The
worker configuration and warning are in `desktop-thinking-legacy.json`.
