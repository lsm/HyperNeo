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

The daemon returns a reason code. Each app owns its wording. Codes in **bold** are new or have a
new meaning.

| Case | Code | English | 中文 |
|---|---|---|---|
| Ready | (accepted) | Open preview | 打开预览 |
| Not created yet, or deleted or moved | `missing` | This file isn't there. It hasn't been made yet, or it was moved or deleted. | 这个文件不在那里：可能还没生成，也可能已被移走或删除。 |
| On another computer | `owner_unavailable` | This file is on another computer. Opening files from another computer isn't built yet. | 这个文件在另一台电脑上。从另一台电脑打开文件的功能还没做好。 |
| A relative path with no known folder | **`unknown_folder`** | This path doesn't say which folder it is in, so it can't be found. | 这个路径没写明在哪个文件夹，所以找不到。 |
| Outside what may be shared | `forbidden` | This file is in a private place, such as keys, settings or history, that previews never open. | 这个文件在不对外分享的位置（比如密钥、设置或历史记录），预览不会打开。 |
| The computer won't let HyperNeo read it | **`unreadable`** | This computer doesn't let HyperNeo read this file. | 这台电脑不允许 HyperNeo 读取这个文件。 |
| Too big | `size_limit` | This file is too big to preview here. | 这个文件太大，无法在这里预览。 |
| Unsupported type | `unsupported_type` | This kind of file has no preview yet. | 这种文件还不能预览。 |
| The card or message that named it changed or is gone | **`source_unavailable`** | The message or card that named this file changed or is gone, so it can't open from here. | 提到这个文件的消息或卡片已经改了或不在了，无法从这里打开。 |
| Changed while loading | `file_changed` | This file changed while loading. Open it again. | 读取时文件变了，请重新打开。 |
| This daemon's platform can't open files safely | `safe_open_unavailable` | This computer can't open file previews safely. | 这台电脑无法安全地打开文件预览。 |
| Android, not a picture | (app) | Previews of this kind aren't built on Android yet. | 安卓上还不能预览这种文件。 |
| Any code the app doesn't know | (app) | This file can't be opened right now. | 这个文件现在打不开。 |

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
   // any other open failure                             -> 'forbidden'
   ```

   A non-local caller stays `forbidden`. All three new codes, `unknown_folder`, `unreadable` and
   `source_unavailable`, go into the result enum, or result validation would turn them into errors.
3. **Check without content.** `maxBytes` accepts `0`. The read runs every gate and opens the
   file, as it does today, then returns `kind`, `mediaType`, `width`, `height`, `byteLength` and
   `version` with empty `data`. Pictures are read whole today. A check reads them too, to get the
   size from the header. That is local disk only and nothing is sent.

No new operation, table or column. An older daemon rejects `maxBytes: 0` as invalid input. Apps
then show the row as they do today, so a new app still works with an old daemon.

## Apps: check, then offer

All three apps follow one rule: a file row shows its state before anyone taps it.

- When a row appears, the app sends the check read. At most four checks run at once.
- While the check runs, the row shows the file's name and "Checking…" / 正在检查….
- If the file is ready, the row shows "Open preview". A picture also shows a thumbnail.
- If the check is refused, the row shows that reason's sentence. Tapping it checks again: if the
  file is ready now, the preview opens; if not, the row shows the current reason. A file a worker
  makes after the row appeared opens on the next tap.
- On a tap of a ready row the app does the full read. If the file changed after the check, the
  preview shows the new reason.

A pure function turns a check result into what the row shows:

```ts
fileRow(check: CheckResult | 'pending' | 'unsupported_daemon', platform) ->
  { label: string; tap: 'open' | 'check_again' | 'none'; thumbnail: boolean }
```

The check runs when the row is shown, not when Neo sends the card. A worker may make the file a
minute later. Checking when the card is shown gives the answer that is true at that moment.

### Thumbnails

- A picture that passes the check and is at most 4 MiB gets a thumbnail. The app reads it
  through the same read, then lets the platform scale it down: CSS `object-fit` on the web,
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
- One pure function picks the pictures: those that pass the check, in text order. Another moves
  between them: `galleryStep(index, count, step)`, which never goes past either end.

## What each surface needs

| Surface | Has today | Needs |
|---|---|---|
| Daemon | One read, a catch-all `forbidden`, merge cards left out | Steps 1–3 |
| Web | File rows that never check, previews, single-photo lightbox | Row states and wording, thumbnails, a gallery in the existing lightbox |
| iPhone | File rows that never check, previews, single-photo viewer with pinch zoom | Row states and wording, thumbnails, paging in the existing viewer |
| Android | Pictures inside messages, a full-screen picture, no file rows | File rows with states and wording, picture previews, thumbnails, a pager; other kinds say "not built on Android yet" |

## Build steps

One PR each, in this order. Each builds, passes and makes sense alone. Estimates come from the
touched files at the time of writing.

1. **fix: read files named on standalone cards.** First commit a daemon test that opens a picture
   named on a session-only card and is refused. Then change
   `storage/repositories/public-file-source.ts` and
   `storage/repositories/card-handoff-source.ts`, and extend the standalone verify proof to cover
   a session-only card.
   Estimate: 2 files, 8 lines, 90 test lines.
2. **feat: say why a file can't be opened.** Add the `readRefusal` pure function and the two new
   codes in `lib/artifacts/live-file-read.ts`, and update the API surface snapshot.
   Estimate: 2 files, 35 lines, 110 test lines.
3. **feat: check a file without reading its content.** Allow `maxBytes: 0` in
   `lib/artifacts/live-file-read.ts`.
   Estimate: 1 file, 10 lines, 50 test lines.
4. **feat(web): show a file's state before offering its preview.** Add a pure `file-row.ts`, and
   change `components/artifacts/FileReferenceCards.tsx`, `components/artifacts/LiveFilePreview.tsx`,
   `lib/live-file-client.ts` and the English and Chinese strings.
   Estimate: 6 files, 110 lines, 130 test lines.
5. **feat(web): thumbnails for pictures in Neo's messages and cards.** Change
   `components/artifacts/FileReferenceCards.tsx` and `lib/live-file-client.ts`.
   Estimate: 2 files, 70 lines, 80 test lines.
6. **feat(web): swipe through a message's pictures.** Change `components/PhotoLightbox.tsx` so it
   takes a list and a start index, and pass lists from `neo/NeoMessage.tsx` and
   `components/artifacts/FileReferenceCards.tsx`.
   Estimate: 3 files, 90 lines, 100 test lines.
7. **iPhone: row states and wording.** Change the file reference rows, the live file failure
   wording, the check request in the service, and the string catalog.
   Estimate: 4 files, 90 lines, 80 test lines.
8. **iPhone: thumbnails.** Change the file reference rows.
   Estimate: 1 file, 60 lines, 50 test lines.
9. **iPhone: gallery.** Make the photo viewer page through a list, and pass lists from the message
   and file rows.
   Estimate: 3 files, 80 lines, 60 test lines.
10. **Android: file rows with states and picture previews.** Add the reference read client and a
    file rows view, and wire them into chat and cards, with English and Chinese strings.
    Estimate: 5 files, 150 lines, 120 test lines.
11. **Android: thumbnails and gallery.** Change the message picture view to show thumbnails and add
    a pager. Estimate: 2 files, 120 lines, 90 test lines.

Step 1 fixes the reported bug by itself. Steps 2–3 must reach a daemon before steps 4–11 show the
new states. Until then the apps fall back to today's behaviour.

## Out of scope

- Reading files from another computer. Until it exists, `owner_unavailable` says it isn't built.
- Daemon-made thumbnails or a thumbnail cache on disk.
- Galleries that cross messages.
