# One media gallery per message, card or todo

Tap **After** on a merge card and swipe back to **Before**, just as in chat. Show previews and captions in the body. Put the path or source and Copy in **More**.

**The daemon sends one ordered `media` list.** A client knows the image and video counts as soon as the item arrives. It renders one gallery and chooses an image view or a video player by `kind`.

## What the client receives

Each item carries this projection. Array order is display order. Count by kind, including unavailable entries. An empty list means zero.

```ts
type MediaItem = {
  id: string
  kind: 'image' | 'video'
  caption: string | null
  source: string
  byteLength: number | null
  width: number | null
  height: number | null
  thumbnail: { mediaType: string, data: string } | null
} & (
  | { availability: 'unchecked' | 'available', reason: null }
  | { availability: 'unavailable', reason: string }
)

type MediaDisplay = {
  display: Partial<Record<string, string>>
  media: MediaItem[]
}
```

Unknown sizes and missing thumbnails are null. Dimensions are pixels, thumbnail data is base64 and a refusal reason is a code for localized text. More shows the permitted path, URL or attachment label from `source`.

Key `display` overrides by original field name. Apply each independently, including empty strings, and keep omitted fields unchanged. Collect in field order across a publication’s `shortText` and `fullText`, a question’s `text` and `document`, or a todo’s visible `title`, `status`, `doneWhen`, `instruction`, `report`, `evidence`, `blockedReason` and `nextAction`. Deduplicate across those fields. Project each publication revision separately from its own text. Historical revisions have no attachment array, so never inherit current attachments.

## How every source becomes a gallery

On paired reads, including history, run one synchronous [superpipe](../adr/0004-superpipe-pipelines.md) pipeline named `media.present`. Its four functions are pure. They receive visible fields and authorized metadata. They never query storage, open a file or fetch a URL.

1. `collectMedia` gathers sent photos, staged videos, session and Read tool images, cited snapshots, and saved artifacts (including PR screenshots). Skip Markdown parsing when the field has no path, media extension, link or image markup hint. Otherwise walk bare paths, inline code paths, links, Markdown images and quoted HTML `img src` once. Skip fenced code.
2. `normalizeMedia` assigns the same fields to every candidate. Use known metadata first. A path or markup hint starts `unchecked` with unknown size. Mark known refusals `unavailable` with a reason. Suppress only video markers matched to stored attachments.
3. `orderMedia` preserves sent slots, then text order, then attachment order. Collapse repeated mentions of the same reference. Derive each ID from the item and original upload slot, saved ID or exact owner-bound reference. Preserve repeated uploads and different paths with the same filename. Keep nested cards separate.
4. `presentMedia` returns the list and overrides only display fields containing media. Remove standalone paths. In a sentence, replace a path with its caption or a short label such as “Image 2” matching the numbered preview. Preserve surrounding prose and non-media links. Preserve stored text for authorization, editing and workers. Recompute on edits, expansion and late captures.

Extend paired `file.reference.read` to accept an item, revision and media ID in place of a literal reference. On every read, reload the authorized item and rebuild its list with `media.present`. Reject a stale or missing match. Derive reader arguments from that match, never from client-supplied paths or indexes. Keep the original caller. Every source returns the `file.reference.read` chunk format with the same version and refusal checks.

- Sent photos use `neo.conversation.image.read` with the current conversation ID and `neoConversationImageId(sequence, index)` from the stored ask and original block. Slice the decoded bytes to the requested range.
- Staged videos follow `stagedVideoProjection` to the original request within that conversation. Require its message context and matching snapshot. Use `artifact.file.get` and `artifact.file.read` for video ranges, saved attachments and cited snapshots, checking the owning daemon and artifact context.
- Live paths retain the exact stored source and owner checks in `createLiveFileRead`. Resolve bound Git files through `artifact.reference.resolve` on tap, then use the saved reader. Keep the six-image limit specific to PR capture.
- For session media, derive the owning session and SDK UUID from the visible stored row on the paired daemon. Recheck session access and bind the ID to that pair and the original block position. Reject cross-session matches. Top-level images use `singleMessageReads.image` → `messageImageAt`.
- Read tool images use `singleMessageReads.read` on the same session and result UUID before thinning or capping. Bind the ID to the Read call’s `tool_use_id` and nested image index. Verify the call in that session and extract only the matching image from `tool_use_result` or `tool_result.content`. Never return the raw result or reopen the tool’s path.

Show external images as labeled link tiles (`unavailable` with reason `external_link` and the permitted URL in `source`). Never fetch them automatically or execute HTML. Keep document embeds in their existing viewers. Card handoffs remain Markdown and HTML only. Adding media handoffs would change admission and is out of scope.

Reuse thumbnails or check visible tiles and load images up to 4 MiB. Larger images show dimensions when known and open on tap. Recheck on each visit. Keep failures in place with Retry. Swipe at fit, stop at both ends and show position. Keep web arrows, phone pinch to 10×, pan and Fit. Show a poster or play tile for video and pause it when leaving its page.

## Six steps in 15 PRs

Each row must build and pass independently. Branch from updated `dev` after the preceding PR merges. Keep existing response fields and viewer calls working until their replacements ship. At each switch, replace that view’s media parsing, rows and tap handlers together. Keep document rows and local draft previews.

| PR | Change | Budget |
| --- | --- | --- |
| 1a · Projection | Export the shared types and pure `media.present` pipeline from the shared package. Reuse `artifact-reference.ts` for spans. Cover ordering and stable ID lookup. | Estimate: 5 files, 140 lines, 100 test lines |
| 1b · Reader | Extend `createLiveFileRead` with authorized reload, list rebuild, ID lookup and dispatch as above. Leave feed responses unchanged. | Estimate: 7 files, 155 lines, 130 test lines |
| 2a · Conversations | Project both conversation readers, publications and revisions. Supply photo refs and staged video facts before splitting blocks so mixed sends keep their order. | Estimate: 7 files, 135 lines, 95 test lines |
| 2b · Cards | Project open, standalone and settled questions, matter summaries and full todos. Keep hidden fields out of summaries. | Estimate: 6 files, 120 lines, 85 test lines |
| 3 · Sessions | Capture refs before `mapThinMessageRow` → `thinMessage` strips tool results in `messages.bySession.compact` and before `capSdkMessage` → `capMessageOutput` caps `messages.bySession` and `message.sdkMessages`. For `messages.bySession.logical` and `message.sessionTranscript`, capture before `wire` in `session-transcript-read.ts` drops `tool_use_result`. | Estimate: 8 files, 185 lines, 155 test lines |
| 4a · iPhone data | Decode the projection and build the versioned media loader. Keep current views unchanged. | Estimate: 4 files, 145 lines, 50 test lines |
| 4b · iPhone viewer | Support mixed pages in `PhotoGallery` with `ArtifactVideoDocument`. Build More with source, Copy and export. | Estimate: 4 files, 180 lines, 60 test lines |
| 4c · iPhone messages | Switch `PublicConversation` and `SessionTranscript` messages to the shared row in `MessageView`. | Estimate: 5 files, 155 lines, 50 test lines |
| 4d · iPhone cards | Switch `AskEntry`, open questions, history and `AskTodoRow` to the same row. | Estimate: 5 files, 140 lines, 50 test lines |
| 5a · Android viewer | Build the decoder, loader and mixed pages in `FullScreenPicture` with `MessageVideo`. Add More with source and Copy. | Estimate: 5 files, 200 lines, 75 test lines |
| 5b · Android messages | Switch `decodeChatPage` and `transcriptTurns` with their message and turn views. | Estimate: 5 files, 195 lines, 65 test lines |
| 5c · Android cards | Switch `AskEntry`, `QuestionView` and `TodoRow`. Limit thumbnail work to eight rows while paging across the list. | Estimate: 5 files, 195 lines, 60 test lines |
| 6a · Web viewer | Build the shared loader and mixed `PhotoLightbox` pages with `ArtifactVideo`. Add More with source and Copy. | Estimate: 5 files, 165 lines, 65 test lines |
| 6b · Web conversation | Switch `NeoPublicConversation` and `NeoAskTodos` including settled cards and expanded todos. | Estimate: 5 files, 140 lines, 55 test lines |
| 6c · Web sessions | Switch `NeoMessage`, SDK messages and Read results to the shared row. | Estimate: 6 files, 125 lines, 50 test lines |

**Acceptance check.** For step 3, compare all three feeds before and after on the same long session. Record page latency, payload bytes and Markdown parse counts, including zero parses for plain text without hints. Confirm identical IDs for nested Read images. On each client compare counts and order, swipe from After to Before and check a mixed card with repeated paths, markup, saved images and video. Verify More, zoom, video pause, the ninth tile, retry and return to the same row.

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
