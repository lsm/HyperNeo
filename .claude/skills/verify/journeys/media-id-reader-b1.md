# Media reader 1b: read a media item by its ID

Run `.claude/skills/verify/live-file-read-a2.ts` through `proof-run.sh` as in the A2 journey.

Call `file.reference.read` through `operation.invoke` with `sourceMessageOrCard` and `mediaId` (`ref:<path>`) instead of `reference`. A stored message that names `shot.png` must return the image chunk with `kind: image` and `mediaType: image/png`. An ID the rebuilt list does not hold must return `source_unavailable`. Supplying both `reference` and `mediaId`, or neither, is rejected by the input schema.
