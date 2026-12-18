# Cards 2b: media on questions, matters and todos

Read `neo.snapshot` through `operation.invoke` against an isolated daemon holding a matter whose todo report and open question text name `shot.png`.

The question in `todoAsks[].questions[]`, the standalone question and the todo in the full `todos[]` each carry `media` with `ref:<path>` and a `display` map that swaps the path for `Image 1`. A matter summary keeps `media` only for fields it still shows, so a todo whose report was blanked carries neither `media` nor `display`.
