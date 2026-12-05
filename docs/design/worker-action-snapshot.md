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

## Driver: two additive row fields

On every row of both `elements` and `observations`:

- `walk_order`: the row's position in the walk (its index in `nodes`), so
  the two arrays merge back into one ordered list.
- `scroll_path`: the walk-local ids of the `AXScrollArea`, `AXList`,
  `AXTable` and `AXOutline` ancestors, outermost first, including collapsed
  unnamed ones. Ids count containers in DFS order within one walk. Omitted
  when empty.

`walk_element` passes `scroll_path` down beside `in_web_content`; a
container pushes its id before recursing, whether or not it gets a row.
Old consumers ignore both fields. The patch goes upstream as one PR and
rides the fork's tag until the 0.73.1 move picks up a release with it. The
host passes `structuredContent` through unchanged (`desktop_reads.rs` trims
only Safari's markdown), so the host needs only the new driver pin.

## Daemon: one snapshot, two pure functions

New `lib/desktop/approval-snapshot.ts`:

- `approvalSnapshot(structured, call)` returns `{ value }` or `{ reason }`.
  It merges `elements` and `observations` by `walk_order` and finds the
  target: the row whose index matches the call's `element_token`, or for a
  point, the smallest row frame that holds it. No target is
  `target_unverified`; `truncated: true` or any `degraded_reason` is
  `context_incomplete`. The value is `{ window, target, rows }`: the
  window title, the target's `{ role, label, frame, scroll_path }`, and
  `rows`, the ordered context.
- A row is context when its `scroll_path` is a prefix of the target's
  (outside every list, or in a list that holds the target), or when it is
  a field with a value (`AXTextField`, `AXTextArea`, `AXComboBox`), wherever
  it sits. A transcript row in a sibling list is not context. Each row keeps
  `{ role, label, value }`; ids and frames are left out so a repaint does
  not change them.
- `sameContext(stored, fresh)` is true when the window title, the target's
  role and label, and `rows` are equal in order.

`planActionRead` asks for `max_elements: 600`, the bound the host's own aim
read uses (`desktop_aim.rs`). `readWorkerActionTarget` becomes one
superpipe pipeline, `desktop.readWorkerActionSnapshot`: plan, audited read,
bundle check, `approvalSnapshot`, returning `{ value: snapshot }` or
`{ reason }`. Staging keeps the snapshot on the staged question
(`workerQuestion.snapshot`, beside `action`). `relayWorkerQuestion` already
builds the card from the staged record, so the writer copies it into
`action_json` as `action.snapshot`. The writer's input schemas never accept
`snapshot`; only the staged record carries it, so neither the worker nor
Neo can supply one.

## Card

`NeoQuestionAction` gains `snapshot`. `QuestionAction` (`NeoAskTodos.tsx`)
renders, under the call, the window title and the context rows in order,
the target row marked. A card without a snapshot (staged before this
change) shows the call only, as now, and the dispatch slice refuses it
`context_incomplete`.

## Dispatch slice

Its `prepare` step runs the same snapshot pipeline on a fresh read. No
fresh target with the stored role and label is `target_changed`;
`sameContext` false is `context_changed`. Otherwise it replaces only
`element_token` and `ui_tree_revision` and dispatches, as the parent
design says.

## Tests

1. Pure: a chat fixture (header outside any list, transcript in an unnamed
   scroll area, message field below) keeps the header and field and drops
   the transcript. A new transcript row leaves `sameContext` true; a
   changed header or field value makes it false.
2. Pure: a target inside a list keeps its own list's rows; a point target
   picks the smallest frame; a truncated read is `context_incomplete`.
3. Driver: a collapsed unnamed `AXScrollArea` still adds its id to its
   descendants' `scroll_path`; `walk_order` interleaves both arrays.
4. Staging: the card's `action_json` holds the snapshot read at staging; a
   relay input naming `snapshot` is refused by the schema.
5. Web: an action card shows the header and field rows, marks the target
   and shows no transcript text.
