# Check a file before offering its preview

Status: proposal. Design only; no code in this PR. Daemon paths are under `packages/daemon/src/`,
web paths under `packages/web/src/`. The iPhone and Android apps live in their own repositories.

## In short

A merge card named a picture, `~/HyperNeo/android-start-page/overview.png`. The file existed and
was readable, but its preview said only "You don't have access to this file." Two things went
wrong:

- The daemon did not count that kind of card as a place a file can be named, so it refused the read.
- Every refusal it could not explain came back as `forbidden`, and the apps showed "no access".

This design fixes the first, gives every refusal its own plain reason, and lets the apps check a
file before they offer its preview. It then adds small thumbnails for pictures in Neo's messages
and cards, and a gallery that swipes left and right when one message has several pictures.

## Why this preview was refused

`file.reference.read` (`lib/artifacts/live-file-read.ts`) opens a file only if the message or
card it was opened from names it. `readPublicFileSource`
(`storage/repositories/public-file-source.ts`) loads that text. For a card it accepts two shapes:

- a card on a matter (`askId`), or
- a standalone card that answers a human message (`inputMessageId`).

The coding pack opens merge sign-off cards as standalone cards that hold only Neo's session
(`lib/neo/packs/coding/merge-card.ts`). They have neither field, so `readPublicFileSource` returns
`null`. `prepare` then refuses with its default reason, `forbidden`, before it looks at the path.
The card in the report had exactly this shape: session only, no matter, no input message.

A test daemon reproduces it. A session-only card whose text names an existing PNG is refused with
`forbidden`. Give the same card an input message and the same read returns the image.

The first wrong decision is the source rule. Neo writes a session-only card just like any other
card, so the files it names are just as trustworthy. `questionOwner` already resolves the owner
from the session. `card-handoff-source.ts` has the same rule for files attached to a card, so
those fail the same way.

The second wrong decision is reporting "this card can't be read" as `forbidden`. That told the
human about permissions when the problem was a gap in the daemon.

## Every case, in plain words

The daemon returns a reason code. Each app owns its wording. Codes in **bold** are new.

| Case | Code | English | 中文 |
|---|---|---|---|
| Ready | (accepted) | Open preview | 打开预览 |
| Not created yet, or deleted or moved | `missing` | This file isn't there. It hasn't been made yet, or it was moved or deleted. | 这个文件不在那里：可能还没生成，也可能已被移走或删除。 |
| On another computer | `owner_unavailable` | This file is on another computer. Opening files from another computer isn't built yet. | 这个文件在另一台电脑上。从另一台电脑打开文件的功能还没做好。 |
| A relative path with no known folder | **`unknown_folder`** | This path doesn't say which folder it is in, so it can't be found. | 这个路径没写明在哪个文件夹，所以找不到。 |
| A path previews refuse | `forbidden` | Previews won't open this path. It is in a protected place, goes through a link, or is written in a form they refuse. | 预览不会打开这个路径：它在受保护的位置、经过了链接，或写法不被接受。 |
| The computer won't let HyperNeo read it | **`unreadable`** | This computer doesn't let HyperNeo read this file. | 这台电脑不允许 HyperNeo 读取这个文件。 |
| Too big | `size_limit` | This file is too big to preview here. | 这个文件太大，无法在这里预览。 |
| Unsupported type | `unsupported_type` | This kind of file has no preview yet. | 这种文件还不能预览。 |
| The card or message that named it changed or is gone | **`source_unavailable`** | The message or card that named this file changed or is gone, so it can't open from here. | 提到这个文件的消息或卡片已经改了或不在了，无法从这里打开。 |
| Changed while loading, or a continuation no longer fits | `file_changed`, `invalid_offset` | This file changed while loading. Open it again. | 读取时文件变了，请重新打开。 |
| This daemon's platform can't open files safely | `safe_open_unavailable` | This computer can't open file previews safely. | 这台电脑无法安全地打开文件预览。 |
| Android, a ready file that isn't a picture | (app) | Previews of this kind aren't built on Android yet. | 安卓上还不能预览这种文件。 |
| Any code the app doesn't know | (app) | This file can't be opened right now. | 这个文件现在打不开。 |

Codes that mean something else on another read path or an older daemon get their own wording.
The app knows which path it used and whether the daemon is current, from the check below.

| Path | Code | English | 中文 |
|---|---|---|---|
| Older daemon, live file | `owner_unavailable` | This file is on another computer, or its path doesn't say which folder it is in. | 这个文件在另一台电脑上，或者路径没写明在哪个文件夹。 |
| Older daemon, live file | `forbidden` | This file can't be opened from here. | 这个文件无法从这里打开。 |
| Worker file (handoff) | `owner_unavailable` | The saved copy of this worker file can't be read. | 这份工作文件的保存副本读不出来。 |
| Worker file (handoff) | `forbidden` | Same as `source_unavailable` above: the card no longer lists this file. | 同上方 `source_unavailable`：卡片已不再列出这个文件。 |

On a current daemon `owner_unavailable` from a live read only ever means another computer, and
`forbidden` only means a path previews refuse.

The real cause in this report is the bug above. Once step 1 lands it cannot recur. If some future
card kind is again left out, the human sees `source_unavailable`, not "no access".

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
with `maxBytes: 0` and returns `{ ready, kind, size, version }` or `{ reason }`. It never goes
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
| Inline file links in card and todo text (`NeoAskTodos.tsx`, both link renderers) and in Neo's messages (`NeoPublicConversation.tsx`); the tappable links on iPhone | open on tap, no check | a tap checks first, through the same check store, then opens or shows the reason; a link whose check was refused is drawn muted |
| The preview pane (`LiveFilePreview.tsx`; the file preview on iPhone) | shows the refusal code's sentence | shows the plain sentence and a "Check again" button |
| Worker files attached to a card (`ArtifactCards.tsx`, read by `file.handoff.read`) | open on tap | no precheck: the daemon verifies each one when the card is opened (`lib/neo/card-artifact-admission.ts`), and it is a stored copy. Refusals use the worker-file wording and the pane's "Check again" |
| Saved attachments (`ArtifactCards.tsx`, `NeoPreviewReference.tsx`, read by `artifact.file.*`) | open on tap, with their own states | unchanged: registered copies with their own states |
| Fixed-head Git previews (Git blob links and pull request files, through `artifact.reference.resolve`) | open on tap | unchanged: pinned to a commit, they cannot go missing or change |

### What a row shows

- When a row appears, the app sends the check. At most four checks run at once.
- While the check runs, the row shows the file's name and "Checking…" / 正在检查….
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
- A bigger picture shows its name and pixel size, and loads only when opened. 4 MiB covers
  typical screenshots without pulling dozens of megabytes over a phone connection.
- Thumbnails sit in a row under the message text, each 72 pt high, at most 4 per line.
- The bytes are kept in memory for each reference and `version`. Opening a thumbnail sends the
  check first, which also checks that the card still names the file. If the check returns the same
  `version`, the app shows the kept bytes; otherwise it does the full read or shows the reason.
- The daemon makes no thumbnails, so no image library is added to it.

### Gallery

- When one message or card holds two or more pictures that pass the check, tapping any thumbnail
  opens a gallery at that picture.
- Swipe left for the next picture and right for the previous one. The web also takes the ← and →
  keys and has two buttons. A counter shows "2 / 5".
- Each named file the gallery moves to is opened like a thumbnail: check first, kept bytes only on
  the same `version`.
- The gallery stops at the ends instead of wrapping around.
- On phones, a swipe moves to the next picture only when the picture is zoomed to fit. When
  zoomed in, a drag pans the picture. The viewer's pinch zoom and controls stay as they are.
- Photos the human attached to their own message are a list too, so they use the same gallery.
  On the web that covers `NeoMessage.tsx` and the public chat's photo row in
  `NeoPublicConversation.tsx`, whose stored photos load when shown.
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
   `lib/artifacts/live-file-read.ts` and return the metadata-only answer.
   Estimate: 1 file, 15 lines, 60 test lines.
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
   `Neo/API/LiveNeoService.swift` and the `Neo/API/NeoAPI.swift` protocol and preview stub; row
   states in `Neo/Views/FileReferenceCards.swift`; link checks and "Check again" in
   `FileReferencePreview` in `Neo/Views/LocalFileReference.swift`; wording in
   `Neo/Models/LiveFileDocument.swift` and `Shared/Localizable.xcstrings`. The row call sites in
   `AskEntryCardView.swift`, `AskTodoRow.swift` and `MessageView.swift` already pass text and
   source and don't change.
   Estimate: 6 files, 110 lines, 90 test lines.
9. **iPhone: thumbnails.** Change `Neo/Views/FileReferenceCards.swift`.
   Estimate: 1 file, 60 lines, 50 test lines.
10. **iPhone: gallery.** Give `Neo/Views/PhotoViewer.swift` an optional list and start index.
    `ComposerView.swift`, `MermaidDiagram.swift` and the single-photo cover in `MessageView.swift`
    keep the one-photo form. Pass lists from the attached photos in `MessageView.swift` and from
    `FileReferenceCards.swift`.
    Estimate: 3 files, 80 lines, 60 test lines.
11. **Android: file rows with states and picture previews.** Add `net/FileReferences.kt`
    (reference parsing ported from `previewLinkedReferenceCandidates`, the check, and the chunked
    read) and `FileReferenceRows.kt` (rows, states, opening a picture in the existing full-screen
    view). Show rows in `cards/CardScreen.kt` under the question text and document, and in
    `home/ChatPresentation.kt` under Neo's messages. Strings in `res/values/strings.xml` and
    `res/values-zh-rCN/strings.xml`.
    Estimate: 6 files, 190 lines, 140 test lines.
12. **Android: thumbnails.** Show a sampled thumbnail in `FileReferenceRows.kt`, using a decode
    helper added to `MessagePicture.kt`.
    Estimate: 2 files, 50 lines, 50 test lines.
13. **Android: gallery.** Give `FullScreenPicture` in `MessagePicture.kt` an optional list and a
    pager. The single-picture call sites in `home/ChatPresentation.kt` and
    `session/SessionScreen.kt` keep their form. Pass lists from `FileReferenceRows.kt` and from
    message pictures in `home/ChatPresentation.kt`.
    Estimate: 3 files, 80 lines, 60 test lines.

Step 1 fixes the reported bug by itself. Steps 2–3 must reach a daemon before steps 4–13 show the
new states. Until then the apps see `old_daemon` and behave as they do today.

## Out of scope

- Reading files from another computer. Until it exists, `owner_unavailable` says it isn't built.
- Daemon-made thumbnails or a thumbnail cache on disk.
- Galleries that cross messages.
- Changes to saved attachments, fixed-head Git previews and `file.handoff.read`.
