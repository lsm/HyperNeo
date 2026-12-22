# Agent review routing

From packages/daemon with the isolated environment in SKILL.md, render the
coding-enabled Neo prompt and a fresh coding worker start with Bun.

```ts
import { neoPrompt } from './src/lib/neo/prompt.ts';
import { neoSettingsPackBriefs } from './src/lib/neo/packs/index.ts';
import { withCodingWorkerStartBrief } from './src/lib/neo/packs/coding/worker-worktree-brief.ts';
console.log(neoPrompt(neoSettingsPackBriefs()));
console.log(await withCodingWorkerStartBrief('Request a design review'));
```

Check that Neo assigns agent reviews only through neo.coding.assign and the
worker sees the ban on codex exec and other agent CLIs before the request.
