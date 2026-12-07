---
id: work.find
---
Find open work and the places it lives (project folders, Spaces) on this daemon and every attached daemon; it is also the project list. Places come most recent first, the calling Neo project's own folders ahead, each with its open sessions, threads, tasks or Space agents, even when nothing in it is open.

- text matches place names, work titles and message content; under three characters it matches titles only. id returns the work whose ref id matches, closed or not, and wins over text. session returns only work titled exactly that name and says whether the match is exact, ambiguous (all candidates) or none (near lists the closest); send only to an exact match, otherwise tell the human the candidates or the miss. folder takes a path as the human wrote it (~ allowed); an existing directory is returned even when no work has run there. includeClosed adds ended and archived work.
- Only the 50 most recent places and each place's most recent work are searched. A daemon or adapter that cannot answer is listed under unreachable. When the reply has a cursor, repeat the same query with it for the next page; more without a cursor means items were left out, so narrow with text, folder or spaceId.
- Snippet handles are for work.read only; send or propose with the item ref.
