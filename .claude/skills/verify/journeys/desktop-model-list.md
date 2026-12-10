# Desktop-control model list at worker start

A Neo todo with `desktopApps` can start on a named model from
`desktopControlModels`. The saved entry supplies thinking effort and leads the
worker's recovery chain. Without a pick, the worker starts on the first runnable
entry. An empty list without a pick uses the session default.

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
answers its card, and the todo starts. The journey reads the worker via
`session.get` and compares its settings with `neo.todo.read`. It edits and
retargets the same todo using a saved model ID in uppercase and confirms the
opening message reaches the canonical model.

The eligibility run prints seven PASS lines and saves these observations:

- `desktop-model-list-start.json`: template `worker.desktop`, model
  `desk-second`, effort `low` from the list, a chain of `desk-second` then
  `desk-first`, and one turn received by the model server for `desk-second`;
- `desktop-model-list-picks.json`: the requested and actual model match at
  start, an unlisted pick is refused on add and edit, and the same todo runs on
  `desk-first` after its target is edited to `DESK-FIRST` and retargeted;
- `desktop-model-list-guidance.json`: `neo.pack.read` returns the model-pick
  instructions and the saved provider and model IDs in order. Reading it again
  after settings are cleared returns an empty list;
- `desktop-model-list-default.json`: with the list cleared and the target
  omitted, a fresh desktop worker runs the session default and has no saved
  desktop model chain. A prior todo with a populated list and no pick starts on
  `desk-first`;
- `desktop-model-list-refused.json`: asking for the ineligible `eyes-off` model
  is blocked with a reason naming the entry, binds no worker and sends nothing
  to any model.

`desktop-model-list-admission.json` records catalog eligibility and whether the
first todo bound a worker. Without provider-row eligibility, both Messages
models are ineligible and the todo cannot bind a worker.

Omit `--eligibility-only` to also exercise 529 recovery. After SDK retries,
the worker should move from `desk-first` to `desk-second` without recording a
model limit. Pass prints `desktop model list overload PASS` and saves
`desktop-model-list-recovered.json`.

Negative control: dropping the requested identity makes the first assertion
fail because the worker starts on `desk-first`. With the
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

The helper saves ` MEDIUM ` and `medium` through the live settings RPC. Both
entries are saved as `medium`. A subsequent save with `think16k` is refused
with the field, value and supported levels. The prior list stays saved. The
helper creates a desktop worker that is assigned Medium without a warning.

Pass prints `desktop thinking save PASS` and `desktop thinking worker PASS`.
The RPC refusal and saved rows are in `desktop-thinking-save.json`. The
worker configuration and warning are in `desktop-thinking-worker.json`.
