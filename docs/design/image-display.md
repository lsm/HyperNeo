# One media gallery per message, card or todo

Tap **After** on a merge card and swipe back to **Before**, just as in chat. Show previews and captions in the body. Put the path or source and Copy in **More**.

**The daemon sends one ordered `media` list.** A client knows the image and video counts as soon as the item arrives. It renders one gallery and chooses an image view or a video player by `kind`.

## What the client receives

A question mentions the same screenshot twice and includes a video. The client can count one image and one video before checking the live file.

```json
{
  "display": { "text": "Compare the layout with the recording." },
  "media": [
    { "id": "a", "kind": "image", "caption": "Layout", "source": "layout.png", "byteLength": null, "availability": "unchecked" },
    { "id": "b", "kind": "video", "caption": "Recording", "source": "demo.mp4", "byteLength": 825400, "availability": "available" }
  ]
}
```

Array position is the order. Count by kind, including unavailable entries. An empty list means zero. Derive the stable ID from the item and the original upload slot, saved ID or exact reference and owner. Keep it when pages move or a read fails. Source is the permitted path, URL or attachment label for More. A handoff exposes only its public name.

## How every source becomes a gallery

On paired reads, including history, run one synchronous [superpipe](../adr/0004-superpipe-pipelines.md) pipeline named `media.present`. Its four functions are pure. They receive visible fields and authorized metadata. They never query storage, open a file or fetch a URL.

1. `collectMedia` gathers sent photos, staged videos, session and Read tool images, cited snapshots, saved artifacts (including PR screenshots) and verified handoffs. Walk visible text once for bare paths, inline code paths, links, Markdown images and quoted HTML `img src`. Skip fenced code.
2. `normalizeMedia` assigns the same fields to every candidate. Use known metadata first. A path or markup hint starts `unchecked` with unknown size. Mark known refusals `unavailable` with a reason. Suppress only video markers matched to stored attachments.
3. `orderMedia` preserves sent slots, then text order, then attachment order. Collapse repeated mentions of the same reference. Preserve repeated uploads and different paths with the same filename. Keep nested cards separate.
4. `presentMedia` returns the list and overrides only display fields containing media. Replace image syntax and paths with previews, retaining captions, surrounding prose and non-media links. Preserve stored text for authorization, editing and workers. Recompute on edits, expansion and late captures.

Extend paired `file.reference.read` to accept an item, revision and media ID in place of a literal reference. The handler rechecks membership and the caller's access, then delegates to the original reader. Return one chunk format. Keep live version checks, immutable snapshots, handoff hashes and video ranges. Resolve bound Git files only on tap. Keep the six-image limit specific to PR capture. Never execute HTML or let the daemon fetch arbitrary URLs. Allowed external images load on tap without credentials. Blocked sources keep a labeled tile. Embedded document contents stay in their existing viewers.

Reuse thumbnails or check visible tiles and load images up to 4 MiB. Larger images show dimensions when known and open on tap. Recheck on each visit. Keep failures in place with Retry. Swipe at fit, stop at both ends and show position. Keep web arrows, phone pinch to 10×, pan and Fit. Show a poster or play tile for video and pause it when leaving its page.

## Four PRs

The 16-PR plan repeated source handling across clients. The eight-PR revision still gave photos and videos different paths. One media contract removes the source-by-source rollout and the proposed image-only reader. Ship the contract with its producer, then one PR per client. The daemon change is larger and must ship first. Existing fields keep older apps working. Updated clients remove source-specific media parsing, rows and tap handlers. Only `media` drives the gallery for delivered items. Drafts keep local previews until delivery.

| PR | Change | Budget |
| --- | --- | --- |
| 1 · Daemon and shared types | Return `display` and `media` from both conversation readers, publications, question and todo reads, and sessions before output capping. Supply both chat paths with photo refs and staged video facts before splitting the blocks, so mixed sends keep their order. Reuse `artifact-reference.ts` for text spans. Extend `readCardArtifactFacts` and `createCardHandoffRead` to admit validated media. Add media selection to `createLiveFileRead`. | Estimate: 16 files, 330 lines, 240 test lines |
| 2 · iPhone | Decode the list in `PublicConversation`, `AskEntry` and `SessionTranscript`. Use `PhotoGallery` with `ArtifactVideoDocument` for video pages. Remove separate photo, path, video and saved-image taps from messages, questions and todos. | Estimate: 9 files, 230 lines, 125 test lines |
| 3 · Android | Decode the list in `decodeChatPage`, `AskEntry` and `transcriptTurns`. Replace picture, video and media file rows with `FullScreenPicture` and `MessageVideo`. Bound thumbnail work to eight rows while paging across the full list. | Estimate: 8 files, 220 lines, 120 test lines |
| 4 · Web | Use `PhotoLightbox` with `ArtifactVideo` for conversation, question, todo and session views, including SDK and Read blocks. Remove per-source gallery builders and media rows. Keep document rows. | Estimate: 10 files, 250 lines, 140 test lines |

**Acceptance check.** Compare counts, order and IDs on all three clients before any file loads. Open the second sign-off screenshot and swipe back. Repeat on a mixed card with duplicate paths, markup, a saved image, a handoff and video. Check that paths appear only in More. Verify zoom, video pause, the ninth tile and retry after restoring a missing file. Close back to the same row with answer buttons intact.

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
