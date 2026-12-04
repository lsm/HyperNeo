# Pipeline ratchet

The user surface is the CI quality command. Run from the checkout root after
`bun install --frozen-lockfile`, with Bun 1.4.4:

```bash
bun run check:pipeline-ratchet
bun run test:pipeline-ratchet
bun run test:ci-ratchet-base
```

The first prints every ratchet count with a file and source label for each entry
and exits zero at the committed baseline. The second exercises the CLI against disposable repositories and checks that each
count increase, an increased baseline, and a malformed baseline fail. A decrease
requires `bun run check:pipeline-ratchet --update` to lower the baseline.
The task-message route regression runs with `bun run test:system-map` after
dependency installation.

For a full-source proof, add an untracked source file under `packages/daemon/src`
containing `defineOperation({ name: 'proof.ratchet', execute: () => 1 });`, run
`bun run check:pipeline-ratchet` and confirm the missing count rises and the
command exits one. Remove that file and confirm the command exits zero again.
Use a fresh, uniquely named file and do not commit it.

The reader follows direct local pipeline bindings. Forwarded names and routes it
cannot follow count as unreadable; a literal pipeline found in another lexical
scope does not establish a route. It compares the baseline with `DB_RATCHET_BASE`
(or `origin/dev`) so a source change cannot raise the ceiling by editing JSON.

CI selects the previous dev commit on a dev push, the tagged commit's first parent on a tag
push, and the current dev tip for pull requests and manual dispatches. The tag
fixture advances dev to a lower baseline, then requires the earlier tag to pass
against its first parent while the later dev comparison rejects it. It also checks
that raising the baseline in a tagged commit is still refused.

Run `bun run system-map effects` to list effects outside pipelines, shell
pipelines and web paths with and without pipelines. Shell entries include the pipeline name and the binding or function at the
declaration or factory call site. On the repository's tree, run:

```bash
bash .claude/skills/verify/pipeline-ratchet.sh "$RUN/evidence"
```

The proof checks `neo.restart`, `neo.todo.retarget` and a covered web runner.
Temporary sources add nine outside effects, two same-named shell factory calls,
an uncovered web request and an operation with a missing pipeline.
The effects include a CTE write, same-line callbacks, a file permission change,
writable opens and a handle write. The check must exit one with the exact increases
and entries. A read-only query, a read-only open and a write called only by a stage
contribute no increase. The proof also checks that a direct web runner caller
is listed as covered and a conditional caller is omitted.
The script removes its fixture sources and checks the baseline again.

The inventory is static. It follows resolved calls and callbacks from superpipe
stages, including stage parameters of factories. A helper used both in a stage
and from a direct path still counts. Effect markers cover named Node filesystem
mutators, opens with writable string flags, and writes on handles traced to a
Node filesystem open. They also cover literal SQL writes, fetch and the
repository's named request and delivery calls.
Web paths are named runners, functions that directly return a runner call,
and functions with these effects. Dynamically
assembled SQL, runtime dispatch and UI-only decisions without a named runner
are outside this scan's coverage.
