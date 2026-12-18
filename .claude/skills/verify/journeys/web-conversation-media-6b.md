# Web conversation media (6b)

Run the picture-cards journey in `file-reference-cards-b1.md` with `--pictures --more`.
The seeded publication now reaches the browser with the daemon's `media` list and
`display` text, so its five thumbnails and the Large.png row are media tiles, not
scanned paths. Reads carry `mediaId` (`ref:<path>`) instead of `reference`;
`picture-cards-web.mjs` maps them back. Large.png opens the gallery at 6 / 6.

Todo and question tiles use the same component and are covered by
`NeoAskTodos.rows.test.tsx` and `FileReferenceChecks.test.tsx`.
