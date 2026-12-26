import { fileURLToPath } from 'node:url';
import type { ExtensionSkill } from '../../../daemon/src/lib/extensions/contract.ts';

export const SPACE_SKILLS: readonly ExtensionSkill[] = [
  {
    kind: 'builtin-command',
    name: 'space-coordination',
    displayName: 'Space Coordination (POC)',
    description:
      'POC fallback for Space task/workflow coordination through local runtime APIs instead of MCP.',
    commandName: 'space-coordination',
    enabled: true,
    needsScope: true,
    assets: fileURLToPath(new URL('./space-coordination', import.meta.url)),
  },
];
