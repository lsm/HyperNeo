# Todo targets resolve before they are stored

Use the shared setup in SKILL.md and the metadata-only proof wrapper:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/todo-target-identity.ts
```

The helper owns a real daemon on an ephemeral port, a fresh HOME and synthetic
database. It registers no provider and starts no worker or model turn. Through
the production MCP handler, adding send and bind targets using a uniquely
resolvable HyperNeo session prefix must store the full ID. An unknown prefix
must be refused before creating a todo or delivery input. HyperNeo send targets
name provider, model and effort, which new todo work requires
(see send-todo-identity.md).
Instructed todos wait behind an unfinished check-only step so none starts by itself.
A bind target with no instruction and no prerequisite must resolve a prefix to the
full ID and record the todo as doing; an unknown bind target must be refused without
adding a todo.
A multi-todo neo.matter.propose with one resolvable prefix followed by an unknown
prefix must refuse the whole batch before opening an ask or adding any todo or
delivery input. Unit MCP cases also put the unknown target first, requiring zero
dispatches; successful batches
store every canonical reference and perform each lookup once.
The helper also seeds a synthetic Space task. work.find with an exact ID plus
an ignored prefix must return it, as must an explicit Space-adapter prefix lookup.
Adding a todo for that task's short ID must persist its full reference without
dispatch. Prefix-only discovery still defaults to HyperNeo and Codex; explicit
adapter selection and exact-ID precedence must not be suppressed by that default.
After an ask records its worker, deleting only that synthetic session and
reopening the same ask must return the original todo without resolving its old
reference again. A settled parent ask with a child and a new missing target must return its
ask_settled bookkeeping receipt without creating or dispatching work. New-target
batches still resolve completely before any ask/todo mutation.
The saved observed.json contains actual replies and stored target rows.

Focused neo-todo-target tests also cover Codex references, owning-daemon and
adapter isolation, ambiguous prefixes, incomplete discovery and exact IDs.
Both source adapters filter ID prefixes before per-place and archived-history
limits; the Codex reader carries that filter through its existing DB worker.
Those fixtures replace work lookup; they do not prove external Codex discovery.
A listener startup failure leaves this real-daemon journey unverified. Retain
its log and exit status; the wrapper saves evidence and deletes synthetic data.

The helper seeds an accepted historical ask for its unrelated work fixture.
Use new-work-source.md for the real proposal and human-approval path.
