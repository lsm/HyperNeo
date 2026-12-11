# An approval card keeps the window it was approved against

Status: proposal. Design only; no code in this PR. Prerequisite for the
dispatch slice of [worker-effect-approval.md](worker-effect-approval.md).

The dispatch slice must refuse `context_changed` when the window changed
after the human read the card, while ignoring a new message in a chat
transcript. Today it cannot:

- The card stores only the proposed call (`action_json`). The staging read
  (`readWorkerActionTarget`, `worker-action.ts`) checks the reply's
  decision and bundle and drops the window it read.
- That read passes no `max_elements`, so the driver walks its default of
  250 nodes and may stop before the recipient header.
- The Cua driver's macOS walker (`ax/tree.rs`, pinned 0.67.0 and upstream
  `cua-driver-rs-v0.73.1` alike) collapses an unnamed `AXScrollArea` or
  `AXGroup` into its parent with no trace. `get_window_state` then returns
  addressable rows in `elements` and display-only rows in `observations`,
  each in DFS order but in two arrays. Neither array says which rows sit
  inside a scroll area, so transcript text and a recipient header look
  the same.

Upstream 0.73.1 does not fix this. It already carries one ancestry marker,
`in_web_content`, propagated down the walk; scroll ancestry needs the same.

## Driver: additive fields

On every row of both `elements` and `observations`:

- `walk_order`: the row's position in the walk (its index in `nodes`), so
  the two arrays merge back into one ordered list.
- `scroll_path`: the walk-local ids of the `AXScrollArea`, `AXList`,
  `AXTable` and `AXOutline` ancestors, outermost first, including collapsed
  unnamed ones. Ids count containers in DFS order within one walk. Omitted
  when empty.

`walk_element` passes `scroll_path` down beside `in_web_content`; a
container pushes its id before recursing, whether or not it gets a row.
A token names a row of one session's snapshot
(`<snapshot_id>:<element_index>`, `element_token.rs`), and a new read in that session stales it, so the
daemon cannot find the worker's target by comparing tokens. A read
therefore also accepts `locate: { element_token, session }`: the driver
takes the element that token's snapshot cached and answers `located`, the
`walk_order` of the walked node that is the same AX element (`CFEqual`),
or omits it. Old consumers ignore all three. The patch goes upstream as
one PR and rides the fork's tag until the 0.73.1 move picks up a release with it. The
host passes `structuredContent` through unchanged (`desktop_reads.rs` trims
only Safari's markdown), so the host needs only the new driver pin.

## Daemon: one snapshot, two pure functions

New `lib/desktop/approval-snapshot.ts`:

- `approvalSnapshot(structured, call)` returns `{ value }` or `{ reason }`
  for the staging read. It merges `elements` and `observations` by
  `walk_order` and finds the target: the row at `located` for a token
  call, or for a point, the smallest `elements` row frame that holds it.
  The target is always an `elements` row, since only those carry a token;
  an `observations` row never is. No target is `target_unverified`; `truncated: true` or any
  `degraded_reason` is `context_incomplete: <limit>`, and so is a reply that
  lacks a required field (an older driver). The value is
  `{ window, target, rows }`: the window title, the target's
  `{ role, label, at, scroll_path }` with `at` its frame relative to the
  window's origin in whole points, and `rows`, the ordered context.
- Context is what the parent design compares and nothing more: every
  `AXStaticText` row whose `scroll_path` is a prefix of the target's
  (outside every list, or in a list that holds the target), and every
  field value (`AXTextField`, `AXTextArea`, `AXComboBox`) wherever it sits.
  Buttons, images and other controls are not context, so a changing badge
  or toggle does not refuse an approval. Each row keeps
  `{ role, label, value }`; ids and frames are left out so a repaint does
  not change them.
- `matchTarget(stored, freshRows)` re-identifies the target on a later
  read without any index: a new transcript row shifts indices. It keeps
  the fresh `elements` rows with the stored role and label whose `at`
  equals the stored `at`.
  Exactly one is the target; none, or more than one, is `target_changed`.
- `sameContext(stored, fresh)` is true when the window title and `rows`
  are equal in order.

`planActionRead` asks for `max_elements: 600`, the bound the host's own aim
read uses (`desktop_aim.rs`), in its own session `hyperneo-approval`, so
the worker's tokens stay valid, and passes `locate` with the call's token
and session. `readWorkerActionTarget` becomes one superpipe pipeline, `desktop.readWorkerActionSnapshot`: plan, audited read,
bundle check, `approvalSnapshot`, returning `{ value: snapshot }` or
`{ reason }`. Staging keeps the snapshot on the staged question
(`workerQuestion.snapshot`, beside `action`). `relayWorkerQuestion` builds
the card from the staged record, but the writer parses that record with the
strict `WorkerQuestion`, so the relay removes `snapshot` before passing the
report and hands it to `storeWorkerQuestion` as its own argument. The
writer attaches it after parsing, into `action_json` as `action.snapshot`.
No input schema accepts `snapshot`, so neither the worker nor Neo can
supply one.

## Card

`NeoQuestionAction` gains `snapshot`. `QuestionAction` (`NeoAskTodos.tsx`)
renders, under the call, the window title and the context rows in order,
the target row marked. A card without a snapshot (staged before this
change) shows the call only, as now, and the dispatch slice refuses it
`context_incomplete`.

## Dispatch slice

Its `prepare` step reads the window fresh with the same read, merges the
rows, and runs `matchTarget` on the stored target, then builds the fresh
context around the matched row and runs `sameContext`. A failed match is
`target_changed`; a changed context is `context_changed`. Otherwise it
replaces only `element_token` (the matched row's), `ui_tree_revision`
and `session` (`hyperneo-approval`, whose read made that token) and
dispatches, as the parent design says.

## Tests

1. Pure: a chat fixture (header outside any list, transcript in an unnamed
   scroll area, message field below) keeps the header and field and drops
   the transcript. A new transcript row leaves `sameContext` true; a
   changed header or field value makes it false.
2. Pure: a target inside a list keeps its own list's static text; a point
   target picks the smallest frame; a truncated read is
   `context_incomplete`; a changed button title outside the lists leaves
   `sameContext` true.
3. Pure: after a new transcript row shifts indices, `matchTarget` picks
   the control at the stored position, never the one at the old index. Two
   fresh controls with the stored role, label and position, or one that
   moved, are `target_changed`. A point over a static text label inside
   a button picks the button, not the label.
4. Driver: a collapsed unnamed `AXScrollArea` still adds its id to its
   descendants' `scroll_path`; `walk_order` interleaves both arrays;
   `locate` finds a token's element after a row was inserted above it, and
   omits `located` for a stale snapshot.
5. Staging: the staging read leaves the worker's token valid; the relayed
   card's `action_json` holds the snapshot read at staging; a worker or Neo
   input naming `snapshot` is refused by the schema.
6. Web: an action card shows the header and field rows, marks the target
   and shows no transcript text.
