# One image gallery per message, card or todo

Tap **After** on a merge card and swipe back to **Before**, just as in chat. Show the previews and captions in the body. Put the path or source and Copy in **More**.

**The daemon builds one ordered list per item.** Each client displays it with one row of previews and its existing pager.

The original 16 PRs would fix sign-off sooner. They also made three clients parse the same text, reconcile separate galleries and add support for each new source. Eight PRs move that work to the daemon. Estimated production changes fall from about 2,100 lines to 1,450. The first visible fix comes later because the daemon must ship first.

## One item, one list

A question names the **Before** screenshot twice and attaches a saved **After** image. All three clients get the same result.

```json
{
  "display": { "text": "Compare these" },
  "images": [
    { "ref": "…A", "caption": "Before" },
    { "ref": "…B", "caption": "After" }
  ]
}
```

Derive both fields on paired reads, including history. Override only display fields that contain image paths or markup. Preserve captions, prose, non-image links and code examples. Keep original text for authorization, editing and workers. Saving every path as an artifact would freeze edits and duplicate storage.

Put sent photos first, then references in reading order, then attachments in array order. Collapse repeated mentions by owner and exact reference. Preserve repeated uploads and same-named files at different paths. Rebuild on edits and late attachments. Keep nested cards separate. A summary includes only visible fields. Expanding it restores the full document and todo evidence.

Pass each ref unchanged to one paired `image.read` operation. Bind it to the item, revision and source. Recheck membership and permissions with the original caller on every read. Keep live versions, saved snapshots and handoff hashes intact. Return source details for More only after authorization.

Build lists without opening files. Reuse existing thumbnails or read visible pictures up to 4 MiB. Larger tiles show dimensions when known and load on tap. Use the live reader’s metadata, chunks, version and refusal format. Recheck on every visit. Keep failed pages in place with a reason and retry.

Recognize Markdown images and literal quoted HTML `img src` outside code. Resolve bound Git links on tap. Keep the six-image limit on PR capture. Never execute markup or fetch arbitrary URLs in the daemon. An allowed external image loads on explicit tap without credentials. Refused sources show an unavailable tile.

A tile or caption opens its page. Swipe at fit, show position and stop at either end. Keep web arrows, phone pinch to 10×, pan while zoomed and Fit. Videos keep their players. Embedded document images stay under the viewer’s Markdown and sandboxed HTML policies.

## Change plan

One row per PR. Deploy steps 1–5 before switching clients. Keep existing fields for older apps. Once `images` is present, even empty, it replaces all client image discovery and grouping. Local drafts last until the sent item arrives.

| PR | Change | Budget |
| --- | --- | --- |
| 1 · Daemon | Add one image projection to `presentNeoPublications` in `publication-presentation.ts`. Derive display text and ordered refs from one walk of `artifact-reference.ts` plus saved attachments. | Estimate: 5 files, 180 lines, 120 test lines |
| 2 · Daemon | Register `image.read` in `database-catalog.ts`. Route live files, saved images and bound Git selections to `file.reference.read`, `artifact.file.get`, `artifact.file.read` and `artifact.reference.resolve`. Normalize replies and reject mismatched sources. | Estimate: 6 files, 190 lines, 140 test lines |
| 3 · Daemon | Apply the projection to questions and todos through `projectNeoMatterEntries`, `summarizeNeoMatterEntry`, completed pages and `readNeoQuestion`. Include open, standalone and settled cards. Sign-off needs no special case. | Estimate: 5 files, 105 lines, 85 test lines |
| 4 · Daemon | Add sent photos and cited snapshots at `presentNeoPreviewAsk`, and session images before `capSdkMessage` drops bytes. Reuse `readNeoConversationImage`. Extend `messageImageAt` to address nested Read images by block. | Estimate: 8 files, 195 lines, 125 test lines |
| 5 · Daemon | Admit PNG, JPEG, GIF and WebP handoffs on questions and publications. Reuse `prepareLiveFileContent` at admission and read, extend `createCardHandoffRead` and feed the same list and reader. | Estimate: 5 files, 110 lines, 100 test lines |
| 6 · Web | Bind the list to `PhotoLightbox` in conversation, question, todo and session views, including SDK and Read blocks. Use display text and one tile row. Retire separate photo, file and saved-image taps there. | Estimate: 10 files, 245 lines, 140 test lines |
| 7 · iPhone | Decode the display fields in `PublicConversation`, `AskEntry` and `SessionTranscript`. Give `MessageView`, open and settled questions and todo rows one `PhotoGallery` with the shared loader, More and export. | Estimate: 9 files, 220 lines, 125 test lines |
| 8 · Android | Decode the same fields in `decodeChatPage`, `AskEntry` and `transcriptTurns`. Use `FullScreenPicture` for chat, questions, todos and turns. Limit thumbnail work to eight visible rows while swiping across the whole list. | Estimate: 8 files, 210 lines, 120 test lines |

**Acceptance check.** On all three clients, open the second sign-off screenshot and swipe back. Repeat with a mixed item containing a duplicate path, inline image, saved attachment, handoff and video. Check identical order, More, zoom, both ends and the ninth picture. Delete and restore a live file, retry, then close back to the same row. Check that answers still work and old messages need no resend.

## Why the taps differ

The [original preview design](in-app-artifacts.md) gave each saved document its own [Open preview row](https://github.com/lsm/HyperNeo/pull/8038). [Working files moved to live reads](https://github.com/lsm/HyperNeo/pull/9566). [Neo learned to list each screenshot path](https://github.com/lsm/HyperNeo/pull/11491) because a folder has no preview and an HTML bundle can exceed the document limit.

The [file access design](file-preview-access.md#gallery) explicitly left saved attachments alone. The [web gallery](https://github.com/lsm/HyperNeo/pull/13286) grouped photos and checked paths separately. On iPhone, photos and rows gained paging first. A follow-up routed inline paths out of the static sheet into that pager. Android added paging, then limited checks to eight rows to avoid downloading an entire long card. [Merge sign-off](https://github.com/lsm/HyperNeo/pull/13499) later reused saved documents to keep the summary short and the screenshots pinned. Those images never enter the path list.

## What reaches the reader today

| Source and producer | Web | iPhone | Android |
| --- | --- | --- | --- |
| **Sent photos.** Pick, paste, drop or camera where supported. `neo-intake.ts` → `neoDraftPayload`, `Attachment.swift` → `draftPhoto`, `ChatSend.kt` → `sendChat`. Inline bytes or [staged uploads](attachment-upload.md) via `attachment-upload-route.ts` → `createAttachmentUpload`. In `intake.ts`, `resolveNeoIntakeImages` and `neoIntakeImages` handle Neo sends. `conversation-page.ts` → `presentNeoAskImageRefs` returns `image_ref` for `neo.conversation.image.read`. | `NeoPublicConversation.tsx` → `SentMedia` / `RefPhoto` → `PhotoLightbox` | `NeoAPI.swift` → `PublicConversation.entries`, `MessageView.swift` → `openGallery` | `ChatHistory.kt` → `decodeChatPage`, `ChatPresentation.kt` → `MessageBubble` → `MessagePicture` |
| **Work chat and session turns.** Human sends, worker SDK image blocks, assistant output and tool results. `message-send.ts` → `createSendMessageOperation` accepts SDK messages. `message-image-link.ts` → `linkMessageImages` replaces large payloads with paired reads via `message-image-route.ts` → `createMessageImageHandler`. | `NeoMessage.tsx` groups photos. Raw `SDKUserMessage.tsx` opens individual thumbnails. `SDKAssistantMessage.tsx` lacks a photo strip. `ToolResultCard.tsx` → `readImageSources` → `ReadImagePreview` handles Read separately. `SyntheticMessageBlock.tsx` prints image JSON. | `SessionTranscript.swift` → `MessageImages.data` / `refs` → `SessionPaneView.swift` → `MessageView` | `SessionScreen.kt` → `transcriptTurns`, `UserBubble` / `AssistantTurn` → `MessagePicture` per turn |
| **Saved images.** Historical copies, or Neo selects a listed PR file at its head via `pr-file-operation.ts` → `createCodingPrFileOperation`. `git-capture.ts` → `captureGitArtifact` saves it. Neo attaches saved refs via `publication-operation.ts` → `createNeoPublicationOperation`, `question-operations.ts` → `createNeoQuestionOperations` or `todo-operations.ts` → `planNeoTodoEdit` with `done` and evidence. | `PublicEntry`, `QuestionBox`, `SettledQuestionBody` and `TodoRow` → `ArtifactCards.tsx` → `ArtifactPreview.tsx` → `ArtifactImage`, one at a time | `MessageView`, `AskEntryCardView.swift` → `AskQuestionView` and history, `AskTodoRow.swift` → `ArtifactViews.swift` → `ArtifactCardRow` / `ArtifactPreviewSheet` → `ArtifactImageDocument`, one at a time | `AskEntry.kt` and `decodeChatPage` omit these refs. No saved image row. |
| **System merge card.** `merge-signoff.ts` → `codingMergeSignoffCard` uses `merge-preview.ts` → `signoffSummary` to strip markup. `signoffImages` finds up to six distinct same-repo GitHub blob URLs pinned to full commits in Markdown images or HTML `img` tags, using table headers or alt text for Before and After. `refresh-merge-preview.ts` → `refreshMergePreview` → `pr-file-operation.ts` → `captureSignoffFiles` → `merge-signoff-write.ts` → `attach` adds successful captures to that head's question. | Saved rows above | Saved rows above | Question text and document only |
| **Live files.** Neo lists screenshot paths or a contact sheet per `root-turn-end.md`. Workers supply reports through `question-operations.ts` → `stageNeoWorkerQuestion`. `public-file-source.ts` → `readPublicFileSource` binds the stored message, publication revision, question or todo. `artifact-reference.ts` → `previewReferenceCandidates` recognizes bare paths, inline code and links. `live-file-read.ts` → `createLiveFileRead` checks the owner and bytes. | `NeoPublicConversation.tsx` and `NeoAskTodos.tsx` → `FileReferenceCards.tsx` → `openGallery` for multiple checked images. Singletons and `use-file-links.ts` → `useFileLinks` open a pane. | `FileReferenceCards.swift` and `LocalFileReference.swift` → `FileReferenceLinks` share `PhotoGallery.files` for multiple paths, otherwise panel or sheet | `MessageBubble` and `CardScreen.kt` → `QuestionView` use `FileReferenceRows.kt` → `galleryPictures` within eight rows. `AskCard.kt` → `TodoRow` shows text only. |
| **Other references.** A human can cite an open snapshot via `preview-context.ts` → `admitNeoPreviewContext`. A tapped commit link or listed PR file uses `resolve-operation.ts` → `createArtifactReferenceResolve` for messages, publications and todos. | `NeoPreviewReference.tsx` opens the cited file. `ReferenceView.tsx` → `StoredReferenceView` / `ArtifactPrSummary` resolves on tap. | `LiveNeoService.swift` has `resolveArtifact`, but file rows collect local paths. No context tile. | Neither in the gallery |
| **Worker handoff.** `handoffs/operations.ts` → `createHandoffOperations` publishes a file. `message-send.ts` → `prepareHandoff` can carry it between sessions. Only [verified Markdown and HTML](https://github.com/lsm/HyperNeo/pull/10212) pass `card-artifact-admission.ts` → `readCardArtifactFacts` and `handoffs/card-read.ts` → `createCardHandoffRead` on publications and questions. | `ArtifactCards` → `live-file-client.ts` → `readLiveFile` via `file.handoff.read` | `ArtifactRef` expects a saved file, no handoff reader | No handoff reader |
| **Inline markup outside sign-off.** Authors can write image syntax in message or card text. The file scanner skips image nodes, HTML and fenced code. | `MarkdownRenderer.tsx` → `transformMarkdownUrlNodes` links admitted images. `markdown-escape.ts` → `escapeRawHtmlBlocks` escapes HTML. | `MarkdownText.swift` → `inline` renders text. `FileCardReferences.parse` skips image and HTML runs. | `NeoMarkdown.kt` → `inlines` links image labels and prints HTML |
| **Videos.** `staged-video.ts` → `acceptStagedVideos` saves MP4/MOV for Neo. Live files and saved copies play separately. `file-contracts.ts` → `unregisteredArtifact` rejects video as new card evidence. | `NeoPreviewReference` or file pane → `ArtifactVideo` | `MessageView` video tile or file preview → `ArtifactVideoDocument` | `MessageVideo.kt` plays sent videos. Live video rows show an unsupported message. |
