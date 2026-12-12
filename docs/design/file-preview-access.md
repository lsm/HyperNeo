# Check a file before offering its preview

Status: proposal. Design only; no code in this PR. Daemon paths are under `packages/daemon/src/`,
web paths under `packages/web/src/`. The iPhone and Android apps live in their own repositories.

## In short

When a merge sign-off card names a picture by an absolute or home-relative path, the apps offer
its preview. If the file exists and is readable, the preview still says only "You don't have
access to this file." Two things are wrong:

- The daemon does not count that kind of card as a place a file can be named, so it refuses the read.
- Every refusal it can't explain comes back as `forbidden`, and the apps show "no access".

This design fixes the first, gives every refusal its own plain reason, and lets the apps check a
file before they offer its preview. It then adds small thumbnails for pictures in Neo's messages
and cards, and a gallery that swipes left and right when one message has several pictures.

## Why the preview is refused

`file.reference.read` (`lib/artifacts/live-file-read.ts`) opens a file only if the message or
card it was opened from names it. `readPublicFileSource`
(`storage/repositories/public-file-source.ts`) loads that text. For a card it accepts two shapes:

- a card on a matter (`askId`), or
- a standalone card that answers a human message (`inputMessageId`).

The coding pack opens merge sign-off cards as standalone cards that hold only Neo's session
(`lib/neo/packs/coding/merge-card.ts`). They have neither field, so `readPublicFileSource` returns
`null`. `prepare` then refuses with its default reason, `forbidden`, before it looks at the path.

A daemon fixture reproduces it: a card that holds only a session, with no matter and no input
message, whose text names an existing PNG at a home-relative path, the form the apps offer.
The fixture calls the read directly. The read is refused with `forbidden`. Give
the same card an input message and the same read returns the image.

The first wrong decision is the source rule. Neo writes a session-only card just like any other
card, so the files it names are just as trustworthy. `questionOwner` already resolves the owner
from the session. `card-handoff-source.ts` has the same rule for files attached to a card, so
those fail the same way.

The second wrong decision is reporting "this card can't be read" as `forbidden`. That tells the
human about permissions when the problem is a gap in the daemon.

## Every case, in plain words

The daemon returns a reason code. Each app owns its wording and ships every sentence below in
English and in Simplified Chinese, through its existing string catalog, with the same meaning.
Codes in **bold** are new.

| Case | Code | English |
|---|---|---|
| Ready | (accepted) | Open preview |
| Not created yet, or deleted or moved | `missing` | This file isn't there. It hasn't been made yet, or it was moved or deleted. |
| On another computer | `owner_unavailable` | This file is on another computer. Opening files from another computer isn't built yet. |
| A relative path with no known folder | **`unknown_folder`** | This path doesn't say which folder it is in, so it can't be found. |
| Previews may not open it (a protected path, a link, a caller that isn't the paired human, or an open failure with no other code) | `forbidden` | Previews can't open this file from here. |
| The computer won't let HyperNeo read it | **`unreadable`** | This computer doesn't let HyperNeo read this file. |
| Too big | `size_limit` | This file is too big to preview here. |
| Unsupported type | `unsupported_type` | This kind of file has no preview yet. |
| The card or message that named it changed or is gone | **`source_unavailable`** | The message or card that named this file changed or is gone, so it can't open from here. |
| Changed while loading, or a continuation no longer fits | `file_changed`, `invalid_offset` | This file changed while loading. Open it again. |
| This daemon's platform can't open files safely | `safe_open_unavailable` | This computer can't open file previews safely. |
| Android, a ready file that isn't a picture | (app) | Previews of this kind aren't built on Android yet. |
| Any code the app doesn't know | (app) | This file can't be opened right now. |

Codes that mean something else on another read path or an older daemon get their own wording.
The app knows which path it used and whether the daemon is current, from the check below.

| Path | Code | English |
|---|---|---|
| Older daemon, live file | `owner_unavailable` | This file is on another computer, or its path doesn't say which folder it is in. |
| Worker file (handoff) | `owner_unavailable` | The saved copy of this worker file can't be read. |
| Worker file (handoff) | `forbidden` | Same as `source_unavailable` above: the card no longer lists this file. |

On a current daemon `owner_unavailable` from a live read only ever means another computer.
`forbidden` keeps one neutral sentence on every daemon, because it covers more than paths.

Once step 1 lands, session-only cards are read like any other card. If some future card kind is
left out again, the human sees `source_unavailable`, not "no access".

Why some cases share a code:

- **Not yet made vs. deleted or moved.** The daemon keeps no record of whether a path ever
  existed. Recording that would be a second copy of a fact the file system already holds. One
  honest sentence covers both.
- **Another computer, offline or online.** Reads from another computer are not built at all.
  Today `owner_unavailable` means "not built yet", and the wording says so. When remote reads are
  built, that work adds the offline case.

## Daemon: one read, honest reasons, a check without content

`file.reference.read` stays the only path. A check is the same read, asking for no content.

1. **The source rule.** `readPublicFileSource` uses `work.questionOwner(question)` for every
   card. `card-handoff-source.ts` drops its `input_message_id` condition the same way. The trust
   rule doesn't change: the reference must appear in text the daemon recorded for that card.
2. **The reasons.** In `live-file-read.ts` a pure function maps each finding to one code:

   ```ts
   function readRefusal(finding: Finding): Reason
   // no source, or the reference is not in its text  -> 'source_unavailable'
   // the source changed between the check and the read -> 'source_unavailable'
   // unsafe_path or sensitive_path                      -> 'forbidden'
   // ambiguous_context                                  -> 'unknown_folder'
   // owner on another daemon                            -> 'owner_unavailable'
   // open errno 2                                       -> 'missing'
   // open errno 1 or 13                                 -> 'unreadable'
   // any other open failure, such as a link            -> 'forbidden'
   ```

   A non-local caller stays `forbidden`. All three new codes, `unknown_folder`, `unreadable` and
   `source_unavailable`, go into the result enum, or result validation would turn them into errors.
3. **Check without content.** `maxBytes` accepts `0`, only with `offset: 0`. The read runs every
   gate and opens the file as it does today, then answers:

   ```ts
   { accepted: true, path, kind, mediaType?, width?, height?, version,
     byteLength, nextOffset: 0, complete: byteLength === 0, data: '' }
   ```

   `version` is the one a content read of the same file would return now, because it comes from
   the file's stat before any bytes are read. Pictures are read whole today, and a check reads them
   too, for the size in the header. That stays on local disk; nothing is sent.

No new operation, table or column. `file.handoff.read` is unchanged and keeps `maxBytes >= 1`.

## Apps: check, then offer

### One check path

Each app gets one check function next to its existing read: `checkLiveFile` in
`lib/live-file-client.ts` on the web, and its counterparts on the phones. It sends one request
with `maxBytes: 0` and returns
`{ ready, kind, mediaType, byteLength, width, height, version }` or `{ reason }`. It never goes
through the chunk collector. The collector keeps refusing an empty, incomplete chunk, so a
check answer can't be mistaken for content. If the daemon rejects `maxBytes: 0` as bad input,
it is an older daemon: the check returns `old_daemon`, the row works as it does today, and
refusals use the older-daemon wording.

Check results are kept in memory per source, reference and `version`, in one place per app.
Every entry point below reads and writes that one place, so a row and an inline link for the
same file always agree.

### Every entry point

| Entry point | Today | After |
|---|---|---|
| File rows under a card or message (`FileReferenceCards.tsx` on the web; the file reference rows on iPhone; new rows on Android) | open on tap, no check | check when shown; state, retry, thumbnail |
| Inline file links on the web: card and todo text (`NeoAskTodos.tsx`, both link renderers) and Neo's messages (`NeoPublicConversation.tsx`) | open the pane on tap, no check | the link handler checks first, through the check store. Ready opens the pane and reads; refused opens the pane on the reason without reading. A link whose check was refused is drawn muted |
| Inline file links on iPhone (`FileReferenceLinks` in `LocalFileReference.swift`), which open either the work panel (`panel.openFile`) or a sheet | open on tap, before the preview view exists | the `openURL` action itself checks first, before choosing the panel or the sheet, so both paths get the same answer. Ready opens as today; refused opens the same panel or sheet on the reason, with "Check again". The links are drawn muted from the check store |
| The preview pane (`LiveFilePreview.tsx`; the file preview on iPhone) | shows the refusal code's sentence | shows the plain sentence and a "Check again" button |
| Worker files attached to a card (`ArtifactCards.tsx`, read by `file.handoff.read`) | open on tap | no precheck. The daemon checks each one when the question or publication is recorded (`readCardArtifactFacts` in `neo.question.ask` and the publication operation). The read when opened can still fail, for example when the stored copy is gone or altered (`lib/handoffs/card-read.ts`). Then the pane shows the worker-file wording and "Check again" |
| Saved attachments (`ArtifactCards.tsx`, `NeoPreviewReference.tsx`, read by `artifact.file.*`) | open on tap, with their own states | unchanged: registered copies with their own states |
| Fixed-head Git previews (Git blob links and pull request files, through `artifact.reference.resolve`) | open on tap | unchanged. The content is pinned to a commit, but the preview is unavailable when the commit or path can't be fetched (`lib/artifacts/git-blob.ts`); that keeps its current wording |

### What a row shows

- When a row appears, the app sends the check. At most four checks run at once.
- While the check runs, the row shows the file's name and "Checking…".
- If the file is ready, the row shows "Open preview". A picture also shows a thumbnail.
- If the check is refused, the row shows that reason's sentence. Tapping it checks again: if the
  file is ready now, the preview opens; if not, the row shows the current reason. A file a worker
  makes after the row appeared opens on the next tap.
- Tapping a ready row does a full read without a `version`, so it always gets the current file.
  If that read returns a different `version` than the check, the app shows the new content and
  updates the kept check and thumbnail. If the read is refused, the preview shows the reason and
  the row takes it too.
- On Android, a ready file that isn't a picture shows "Previews of this kind aren't built on
  Android yet" and does nothing on tap.

A pure function turns a check result into what the row shows:

```ts
fileRow(check: CheckResult | 'pending' | 'old_daemon', path: 'live' | 'handoff', platform) ->
  { label: string; tap: 'open' | 'check_again' | 'none'; thumbnail: boolean }
```

The check runs when the row is shown, not when Neo sends the card. A worker may make the file a
minute later. Checking when the card is shown gives the answer that is true at that moment.

### Thumbnails

- A picture that passes the check and is at most 4 MiB gets a thumbnail. The app reads it
  through the existing read, then lets the platform scale it down: CSS `object-fit` on the web,
  `preparingThumbnail` on iPhone, `inSampleSize` on Android.
- A bigger picture shows its name and its pixel size, taken from the check, and loads only when
  opened. 4 MiB covers typical screenshots without pulling dozens of megabytes over a phone
  connection.
- Thumbnails sit in a row under the message text, each 72 pt high, at most 4 per line.
- The bytes are kept in memory for each reference and `version`. Opening a thumbnail sends the
  check first, which also checks that the card still names the file. If the check returns the same
  `version`, the app shows the kept bytes; otherwise it does the full read or shows the reason.
- The daemon makes no thumbnails, so no image library is added to it.

### Gallery

- When one message or card holds two or more pictures that pass the check, tapping any of them
  opens a gallery at that picture. That is a thumbnail, or the name row of a picture over 4 MiB,
  so a message whose pictures are all large still opens the gallery. Large pictures load when
  the gallery reaches them.
- Swipe left for the next picture and right for the previous one. The web also takes the ← and →
  keys and has two buttons. A counter shows "2 / 5".
- Each named file the gallery moves to is opened like a thumbnail: check first, kept bytes only on
  the same `version`.
- The gallery stops at the ends instead of wrapping around.
- On phones, a swipe moves to the next picture only when the picture is zoomed to fit. When
  zoomed in, a drag pans the picture. The viewer's pinch zoom and controls stay as they are.
- Photos the human attached to their own message are a list too, so they use the same gallery.
  On the web that covers `NeoMessage.tsx` and the public chat's photo row in
  `NeoPublicConversation.tsx`, whose stored photos load when shown. On Android it covers the
  pictures of one message in `home/ChatPresentation.kt` and of one turn in
  `session/SessionScreen.kt`.
- The viewers keep their single-picture form. A list is optional, so the callers that show one
  picture don't change.
- One pure function picks the pictures: those that pass the check, in text order. Another moves
  between them: `galleryStep(index, count, step)`, which never goes past either end.

## What each surface needs

| Surface | Has today | Needs |
|---|---|---|
| Daemon | One read, a catch-all `forbidden`, merge cards left out | Steps 1–3 |
| Web | File rows and inline links that never check, previews, single-photo lightbox | One check path and store, row and link states, pane retry, thumbnails, an optional list in the lightbox |
| iPhone | File rows and links that never check, previews, single-photo viewer with pinch zoom | The same, with paging in the existing viewer |
| Android | Pictures inside messages, a full-screen picture, no file rows | File rows with states and wording, picture previews, thumbnails, a pager; other kinds say "not built on Android yet" |

## Build steps

One PR each, in this order. Each builds, passes and makes sense alone. Estimates come from the
touched files at the time of writing. Web paths are under `packages/web/src/`; iPhone paths are
in the iPhone app's repository, Android paths under `app/src/main/` in the Android app's.

1. **fix: read files named on standalone cards.** First commit a daemon test that opens a picture
   named on a session-only card and is refused. Then change
   `storage/repositories/public-file-source.ts` and
   `storage/repositories/card-handoff-source.ts`, and extend the standalone verify proof to cover
   a session-only card.
   Estimate: 2 files, 8 lines, 90 test lines.
2. **feat: say why a file can't be opened.** Add the `readRefusal` pure function and the three
   new codes in `lib/artifacts/live-file-read.ts`, and update the API surface snapshot.
   Estimate: 2 files, 35 lines, 110 test lines.
3. **feat: check a file without reading its content.** Allow `maxBytes: 0` with `offset: 0` in
   `lib/artifacts/live-file-read.ts` and return the metadata-only answer. The published input
   minimum moves from 1 to 0, so update the API surface snapshot (`api-surface.json`, checked by
   `check:api-surface`) in the same PR.
   Estimate: 2 files, 17 lines, 60 test lines.
4. **feat(web): show a file row's state before offering its preview.** Add `checkLiveFile` and
   the check store to `lib/live-file-client.ts`, a pure `lib/file-row.ts`, row states in
   `components/artifacts/FileReferenceCards.tsx`, and the English and Chinese strings.
   Estimate: 5 files, 110 lines, 130 test lines.
5. **feat(web): check inline file links and retry in the preview.** Route the inline links in
   `neo/NeoAskTodos.tsx` (both renderers) and `neo/NeoPublicConversation.tsx` through the check
   store; add "Check again" and the per-path wording to `components/artifacts/LiveFilePreview.tsx`;
   use the worker-file wording in `components/artifacts/ArtifactCards.tsx`.
   Estimate: 4 files, 70 lines, 90 test lines.
6. **feat(web): thumbnails for pictures in Neo's messages and cards.** Change
   `components/artifacts/FileReferenceCards.tsx` and `lib/live-file-client.ts`.
   Estimate: 2 files, 70 lines, 80 test lines.
7. **feat(web): swipe through a message's pictures.** Give `components/PhotoLightbox.tsx` an
   optional list and start index; `components/AttachmentPreview.tsx`,
   `components/sdk/SDKUserMessage.tsx` and single `PhotoThumbnail` uses keep the one-photo form.
   Pass lists from `neo/NeoMessage.tsx`, the photo row in `neo/NeoPublicConversation.tsx` and
   `components/artifacts/FileReferenceCards.tsx`.
   Estimate: 4 files, 100 lines, 110 test lines.
8. **iPhone: row and link states and wording.** Add the check next to `readLiveFile` in
   `Neo/API/LiveNeoService.swift` and the `Neo/API/NeoAPI.swift` protocol and preview stub, with
   the check store. Row states in `Neo/Views/FileReferenceCards.swift`. In
   `Neo/Views/LocalFileReference.swift`, the `openURL` action of `FileReferenceLinks` checks
   before it calls `panel.openFile` or sets the sheet. `FileReferencePreview`, which both the
   panel and the sheet show, takes a refused result from the store and shows it with "Check
   again" instead of reading. The links read the store to draw refused files muted. Wording in
   `Neo/Models/LiveFileDocument.swift` and `Shared/Localizable.xcstrings`. The row call sites in
   `AskEntryCardView.swift`, `AskTodoRow.swift` and `MessageView.swift` already pass text and
   source and don't change.
   Estimate: 6 files, 130 lines, 100 test lines.
9. **iPhone: thumbnails.** Change `Neo/Views/FileReferenceCards.swift`, with the pixel size on
   rows of large pictures.
   Estimate: 1 file, 60 lines, 50 test lines.
10. **iPhone: gallery.** Give `Neo/Views/PhotoViewer.swift` an optional list and start index.
    `ComposerView.swift`, `MermaidDiagram.swift` and the single-photo cover in `MessageView.swift`
    keep the one-photo form. Pass lists from the attached photos in `MessageView.swift`, and from
    thumbnails and large-picture name rows in `FileReferenceCards.swift`.
    Estimate: 3 files, 80 lines, 60 test lines.
11. **Android: read file references.** Add `net/FileReferences.kt`: reference parsing ported
    from `previewLinkedReferenceCandidates`, the check, and the chunked read, with its check store.
    No screen uses it yet; unit tests cover it.
    Estimate: 1 file, 110 lines, 110 test lines.
12. **Android: file rows with states and picture previews.** Add `FileReferenceRows.kt` (rows,
    states, retry). Make the private `FullScreenPicture` in `MessagePicture.kt` openable from a
    file row, since today only the `MessagePicture` wrapper owns the tap. Show rows in
    `cards/CardScreen.kt` under the question text and document, and in `home/ChatPresentation.kt`
    under Neo's messages. Strings in `res/values/strings.xml` and `res/values-zh-rCN/strings.xml`.
    Estimate: 6 files, 110 lines, 80 test lines.
13. **Android: thumbnails.** Show a sampled thumbnail in `FileReferenceRows.kt`, with the pixel
    size on rows of large pictures, using a decode helper added to `MessagePicture.kt`.
    Estimate: 2 files, 50 lines, 50 test lines.
14. **Android: gallery.** Give `FullScreenPicture` in `MessagePicture.kt` an optional list, a
    start index and a pager, and let `MessagePicture` take its list and index. Pass the message's
    pictures and the tapped index from the loop in `home/ChatPresentation.kt` and from the turn's
    loop in `UserBubble` in `session/SessionScreen.kt`, and pass rows' pictures from
    `FileReferenceRows.kt`. The single agent picture in `session/SessionScreen.kt` keeps the
    one-picture form.
    Estimate: 4 files, 90 lines, 70 test lines.

Step 1 fixes session-only cards by itself. Steps 2–3 must reach a daemon before steps 4–14 show the
new states. Until then the apps see `old_daemon` and behave as they do today.

## Out of scope

- Reading files from another computer. Until it exists, `owner_unavailable` says it isn't built.
- Daemon-made thumbnails or a thumbnail cache on disk.
- Galleries that cross messages.
- Changes to saved attachments, fixed-head Git previews and `file.handoff.read`.
