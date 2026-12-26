# Play media in a Neo reply

Follow the [web video setup](video-web.md) with a fresh web build, Bun 1.5.0,
ffmpeg and a Playwright browser supporting AAC and H.264. Use fresh evidence directories.

```sh
bash .claude/skills/verify/proof-run.sh "$WEB_EVIDENCE" .claude/skills/verify/video-web.ts --inline
bash .claude/skills/verify/proof-run.sh "$RPC_EVIDENCE" .claude/skills/verify/live-file-video.ts
```

The first run publishes Markdown links to three synthetic files through
`neo.publication.publish`. In paired chat, expect three file cards and zero
content reads before tapping. At 1280 and 390 pixels, load each WAV, M4A and MP4
in the message, play and seek to two seconds. Inspect both inline screenshots.
The original browser showed just one video preview row.

Repeat the browser run with `--inline --renamed` and fresh evidence. The MP4
now has a .m4a suffix and must still show video frames alongside genuine audio.

The second run checks versioned byte ranges and rejects a disguised WAV,
oversize audio, a sensitive filename, a symlink and an unmentioned file.
No saved artifact rows or blobs should appear.
