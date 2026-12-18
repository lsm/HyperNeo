# More under a web gallery photo

Run the picture-cards journey in `file-reference-cards-b1.md` with `--more`
appended to the browser phase (`file-reference-cards-b1-proof.mjs RUN PORT
--pictures --more`). At 5 / 6 on Coast.png the dialog shows a More button.
Opening it lists the file's path with a Copy button; the proof saves
`file-gallery-more-1280.png` and `-390.png`. Paging must keep working and Escape
must close the dialog.

Video pages and media-ID reads are covered by `PhotoLightbox.test.tsx`; no web
surface lists video until the conversation switch ships.
