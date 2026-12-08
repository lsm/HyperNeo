# Sending staged attachments

Run this journey on the candidate tree using Bun 1.4.4 and the shared
isolation and cleanup in SKILL.md. The daemon online CI suite runs the same
helper in `attachment-send.test.ts`.

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/attachment-send.ts "$(git rev-parse HEAD)"
```

The helper pairs a synthetic phone, stages photos through the paired PUT and
sends over the paired socket. For `neo.message.send` the receipt shows a
photo-only send with both thumbnails, a mixed send whose images keep their
order, a refusal for an unstaged hash, an inline send, and a replay of an
accepted request after its staged file is deleted. The legacy work-chat
`message.send` shows the same photo-only, missing-file and order checks. In
both routes six mixed blocks are accepted, and seven blocks (with a repeated
hash, or seven unstaged hashes) are refused with the six-image reason before
any file read or persistence. Seven inline images still reach work chat.
The same paired Neo socket sends a staged video alongside a photo and on its
own. Require distinct missing, oversized and artifact-quota refusals, matching
workspace and artifact bytes, and replay without a staged file. The queued
agent input retains the workspace path. The human conversation page shows the
registered video and preserves the original image reference index.
Rejecting a second attachment or a conflicting request ID leaves no new
artifact blob or workspace copy. A rejected send that reuses an accepted blob
keeps that blob. A later send can use all remaining artifact quota.
Reject seven videos in one message and require repeated sends of the same video
to share a single workspace copy. After two consecutive delivery failures and
retries, a page containing only the latest retry still shows the original
attachments.
Send two videos in reverse artifact-ID order and require playback references in
composer order. Replies to a mixed message quote its words, and replies to a
video-only message show the attachment fallback. Reading a plain-text message
page must issue no artifact table query.
For the resulting multi-chunk video, require one full verification on the first
read and no hashing on an unchanged continuation. Modify a byte outside the
requested range and restore the file's modification time. The next read must
verify the complete snapshot again and refuse it.

For browser proof, build the current web checkout and pass `--web` after the
commit argument. Set NODE_PATH and VERIFY_BROWSER when needed as in SKILL.md.
This mode uses ffmpeg for a playable fixture and opens the retried attachment in
the existing video player at phone width. The undelivered video offers Retry
without an edit action that would drop the attachment. Require advancing playback and
retain `attachment-video-playing.png`. The wrapper retains the browser
failure when playback cannot be observed.

Require wrapper exit zero and retain `attachment-send.json` and
`run-status.json`.
